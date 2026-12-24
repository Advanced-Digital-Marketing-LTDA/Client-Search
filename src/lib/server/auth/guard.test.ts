import type { RequestEvent } from '@sveltejs/kit';
import * as fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAccess } from '../access-log.js';
import { connect } from '../db/client.js';
import { accessLogs, users } from '../db/schema.js';
import { acceptTerms, LEGAL_VERSION } from '../legal.js';
import { unreachableUrl } from '../testing/database.js';
import { CONTEXT, ORIGIN, startTotp, uniqueEmail } from '../testing/auth.js';
import { captureLogs } from '../testing/log-capture.js';
import { ADMIN_EMAIL, CookieJar, startWebApp, tokenFor, type WebApp } from '../testing/web.js';
import { localsFor } from '../testing/request-event.js';
import { clearSessionCookie, createAuthHandle, routedPath, safeNext, setSessionCookie } from './guard.js';
import { createSession } from './sessions.js';
import { checkTotp } from './totp-credentials.js';
import { hotp, totpStep } from './totp.js';
import { createUser, findUserByEmail, type User } from './users.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const handle = (admins: readonly string[]) => createAuthHandle(() => app.connection.db, () => admins);

const VISITOR_IP = '2001:db8::77';

async function visit(path: string, token?: string, method = 'GET', routeId: string | null = null, admins: readonly string[] = [ADMIN_EMAIL]) {
  const cookies = new CookieJar();
  if (token !== undefined) cookies.values.set('session', token);
  const logs = captureLogs();
  const event = { url: new URL(path, ORIGIN), request: new Request(new URL(path, ORIGIN), { method }), cookies, locals: localsFor(logs.logger), route: { id: routeId }, getClientAddress: () => VISITOR_IP } as unknown as RequestEvent;
  let resolved = false;
  const response = await handle(admins)({ event, resolve: async () => ((resolved = true), new Response('page')) });
  const body = response.headers.get('content-type')?.startsWith('application/json') ? await response.json() : undefined;
  return { status: response.status, location: response.headers.get('location'), body, resolved, cookies, locals: event.locals, logs };
}

/** A user who has not yet accepted the terms. */
const newcomer = (email = uniqueEmail()) => createUser(app.connection.db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());
const accepted = async (user: User) => {
  await acceptTerms(app.connection.db, captureLogs().logger, CONTEXT, user.id, new Date());
  return { ...user, legalVersion: LEGAL_VERSION };
};
/** A user who has accepted the current terms. */
const newUser = async (email = uniqueEmail()) => accepted(await newcomer(email));

describe('the auth hook', () => {
  it('sends a signed-out visitor of each protected page to sign in, keeping the path and query', async () => {
    for (const path of ['/app', '/app/finds?page=2', '/settings', '/settings/security', '/admin', '/admin/incidents/1', '/admin/settings', '/accept-terms']) {
      expect(await visit(path, undefined, 'POST')).toMatchObject({ status: 303, location: `/signin?${new URLSearchParams({ next: path })}`, resolved: false });
    }
  });

  it('lets anyone reach public pages, and leaves look-alike paths public', async () => {
    for (const path of ['/', '/signin', '/signup', '/application', '/settingsx', '/administrator', '/healthz']) expect(await visit(path)).toMatchObject({ status: 200, resolved: true });
  });

  it('lets Stripe send its events, which it signs', async () => {
    expect(await visit('/api/stripe/events', undefined, 'POST')).toMatchObject({ status: 200, resolved: true });
  });

  it('reads a live session into locals and lets the user through', async () => {
    const user = await newUser();
    const result = await visit('/app', await tokenFor(app.connection, user));
    expect(result).toMatchObject({ status: 200, resolved: true });
    expect(result.locals.user?.id).toBe(user.id);
    expect(result.locals.session?.stage).toBe('signed_in');
    expect(result.cookies.sets.size).toBe(0);
  });

  it('drops an unknown or expired cookie and treats the visitor as signed out', async () => {
    const result = await visit('/signin', 'no-such-token');
    expect(result.cookies.deleted.has('session')).toBe(true);
    expect(result.locals.user).toBeUndefined();
    const user = await newUser();
    const old = await createSession(app.connection.db, captureLogs().logger, user.id, 'signed_in', new Date(Date.now() - 31 * 24 * 60 * 60 * 1000));
    expect(await visit('/app', old.token)).toMatchObject({ status: 303, location: '/signin?next=%2Fapp' });
  });

  it('sends the renewed expiry back in the cookie', async () => {
    const user = await newUser();
    const aging = await createSession(app.connection.db, captureLogs().logger, user.id, 'signed_in', new Date(Date.now() - 20 * 24 * 60 * 60 * 1000));
    const result = await visit('/app', aging.token);
    expect(result.cookies.sets.get('session')).toMatchObject({ value: aging.token, options: { httpOnly: true, expires: expect.any(Date) } });
  });

  it('keeps a session waiting for its second factor out of the app and on the second-factor step', async () => {
    const user = await newUser();
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    expect(await visit('/settings/security', waiting)).toMatchObject({ status: 303, location: '/signin/two-factor' });
    expect(await visit('/signin/two-factor', waiting)).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/api/passkeys/authentication', waiting, 'POST')).toMatchObject({ status: 200, resolved: true });
  });

  it('keeps the second-factor step for waiting sessions only', async () => {
    const user = await newUser();
    expect(await visit('/signin/two-factor')).toMatchObject({ status: 303, location: '/signin' });
    expect(await visit('/signin/two-factor', await tokenFor(app.connection, user))).toMatchObject({ status: 303, location: '/app', resolved: false });
    expect(await visit('/api/passkeys/authentication/options', await tokenFor(app.connection, user), 'POST')).toMatchObject({ status: 409, location: null, body: { message: 'You are already signed in.' }, resolved: false });
  });

  it('guards a path written with percent-escapes the way the router reads it', async () => {
    const user = await newUser();
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    for (const path of ['/%73ettings/security', '/%61pp', '/settings/%73ecurity']) {
      expect(await visit(path, undefined, 'POST')).toMatchObject({ status: 303, location: `/signin?${new URLSearchParams({ next: path })}`, resolved: false });
      expect(await visit(path, waiting)).toMatchObject({ status: 303, location: '/signin/two-factor', resolved: false });
    }
    expect(await visit('/api/passkeys/%72egistration/options', waiting, 'POST')).toMatchObject({ status: 403, body: { message: 'Finish signing in first.' }, resolved: false });
    expect(await visit('/signin/%74wo-factor', await tokenFor(app.connection, user))).toMatchObject({ status: 303, location: '/app', resolved: false });
  });

  it('passes a path the router cannot decode on to the router, which refuses it', async () => {
    const result = await visit('/app%E0%A4%A');
    expect(result).toMatchObject({ status: 200, resolved: true });
    expect(result.logs.lines()).toMatchObject([{ level: 20, msg: 'Path cannot be decoded; the router refuses it', path: '/app%E0%A4%A' }]);
  });

  it('answers the JSON endpoints with JSON errors instead of redirects', async () => {
    const user = await newUser();
    expect(await visit('/api/passkeys/registration/options', undefined, 'POST')).toMatchObject({ status: 401, location: null, body: { message: 'Your sign-in expired. Sign in again.' }, resolved: false });
    expect(await visit('/api/passkeys/authentication', undefined, 'POST')).toMatchObject({ status: 401, location: null, body: { message: 'Your sign-in expired. Sign in again.' }, resolved: false });
    expect(await visit('/api/passkeys/registration', await tokenFor(app.connection, user, 'second_factor'), 'POST')).toMatchObject({ status: 403, location: null, body: { message: 'Finish signing in first.' }, resolved: false });
  });

  it('sends an admin without two-factor sign-in to set it up, and lets them in once they have it', async () => {
    const admin = await accepted((await findUserByEmail(app.connection.db, ADMIN_EMAIL)) ?? (await newcomer(ADMIN_EMAIL)));
    const token = await tokenFor(app.connection, admin);
    const sent = await visit('/app', token);
    expect(sent).toMatchObject({ status: 303, location: '/settings/security?required=1' });
    expect(sent.logs.lines()).toMatchObject([{ msg: 'Access recorded', userId: admin.id }, { msg: 'Admin sent to set up two-factor sign-in', userId: admin.id }]);
    expect(await visit('/settings/security', token)).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/api/passkeys/registration/options', token, 'POST')).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/api/passkeys/registration', token, 'POST')).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/settings/security/other', token)).toMatchObject({ status: 303, location: '/settings/security?required=1' });
    expect(await visit('/api/passkeys/registration/other', token, 'POST')).toMatchObject({ status: 403, location: null, body: { message: 'Turn on two-factor sign-in first.' }, resolved: false });
    const key = await startTotp(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), admin.id);
    await checkTotp(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), admin.id, hotp(key, totpStep(new Date())), new Date(), false);
    expect(await visit('/app', token)).toMatchObject({ status: 200, resolved: true });
  });
});

describe('the terms gate', () => {
  it('sends a signed-in user who has not accepted the current terms to accept them, keeping where they were going', async () => {
    const user = await newcomer();
    const token = await tokenFor(app.connection, user);
    for (const path of ['/app', '/app/finds?page=2', '/settings/security', '/settings/%73ecurity', '/admin/incidents']) {
      expect(await visit(path, token)).toMatchObject({ status: 303, location: `/accept-terms?${new URLSearchParams({ next: path })}`, resolved: false });
    }
    const sent = await visit('/app', token);
    expect(sent.logs.lines()).toMatchObject([{ msg: 'Access recorded' }, { level: 30, msg: 'User sent to accept the current terms', userId: user.id, accepted: null }]);
    expect(await visit('/accept-terms', token)).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/accept-terms?next=%2Fapp', token, 'POST')).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/accept-terms/other', token)).toMatchObject({ status: 303, location: '/accept-terms?next=%2Faccept-terms%2Fother' });
    for (const path of ['/', '/privacy', '/terms', '/pt/privacidade', '/pt/termos', '/signin']) expect(await visit(path, token)).toMatchObject({ status: 200, resolved: true });
  });

  it('lets a user who does not accept the terms still download their data or delete their account', async () => {
    const token = await tokenFor(app.connection, await newcomer());
    expect(await visit('/settings/privacy', token)).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/settings/privacy?/delete', token, 'POST')).toMatchObject({ status: 200, resolved: true });
    expect(await visit('/settings/privacy/export', token)).toMatchObject({ status: 200, resolved: true });
    for (const path of ['/settings/privacy/other', '/settings/privacyx', '/settings/privacy/export/more']) {
      expect(await visit(path, token)).toMatchObject({ status: 303, location: `/accept-terms?${new URLSearchParams({ next: path })}`, resolved: false });
    }
  });

  it('answers a JSON endpoint with a JSON error', async () => {
    const token = await tokenFor(app.connection, await newcomer());
    expect(await visit('/api/passkeys/registration/options', token, 'POST')).toMatchObject({ status: 403, location: null, body: { message: 'Accept the current terms first.' }, resolved: false });
  });

  it('asks again once the terms change', async () => {
    const user = await newcomer();
    await app.connection.db.update(users).set({ legalVersion: '2000-01-01', legalAcceptedAt: new Date() }).where(eq(users.id, user.id));
    const sent = await visit('/app', await tokenFor(app.connection, user));
    expect(sent).toMatchObject({ status: 303, location: '/accept-terms?next=%2Fapp' });
    expect(sent.logs.lines()).toMatchObject([{ msg: 'Access recorded' }, { msg: 'User sent to accept the current terms', accepted: '2000-01-01' }]);
  });

  it('keeps a session waiting for its second factor on that step', async () => {
    const waiting = await tokenFor(app.connection, await newcomer(), 'second_factor');
    expect(await visit('/accept-terms', waiting)).toMatchObject({ status: 303, location: '/signin/two-factor' });
  });

  it('asks an admin to accept the terms before setting up two-factor sign-in, without a loop between the two', async () => {
    const email = uniqueEmail('admin');
    const admin = await newcomer(email);
    const token = await tokenFor(app.connection, admin);
    expect(await visit('/app', token, 'GET', null, [email])).toMatchObject({ status: 303, location: '/accept-terms?next=%2Fapp' });
    expect(await visit('/settings/security', token, 'GET', null, [email])).toMatchObject({ status: 303, location: '/accept-terms?next=%2Fsettings%2Fsecurity' });
    expect(await visit('/accept-terms', token, 'GET', null, [email])).toMatchObject({ status: 200, resolved: true });
    await accepted(admin);
    expect(await visit('/app', token, 'GET', null, [email])).toMatchObject({ status: 303, location: '/settings/security?required=1' });
    expect(await visit('/settings/security', token, 'GET', null, [email])).toMatchObject({ status: 200, resolved: true });
  });
});

describe('the access log', () => {
  const accessOf = (userId: string) =>
    app.connection.db.select({ ip: accessLogs.ip, method: accessLogs.method, route: accessLogs.route }).from(accessLogs).where(eq(accessLogs.userId, userId));

  it('records each request by a signed-in user, or one waiting for a second factor, with its address, method and route', async () => {
    const user = await newUser();
    await visit('/settings/security?tab=passkeys', await tokenFor(app.connection, user), 'POST', '/settings/security');
    await visit('/signin/two-factor', await tokenFor(app.connection, user, 'second_factor'), 'GET', '/signin/two-factor');
    await visit('/no-such-page', await tokenFor(app.connection, user));
    expect(await accessOf(user.id)).toEqual([
      { ip: VISITOR_IP, method: 'POST', route: '/settings/security' },
      { ip: VISITOR_IP, method: 'GET', route: '/signin/two-factor' },
      { ip: VISITOR_IP, method: 'GET', route: null }
    ]);
  });

  it('records nothing for a signed-out visitor or an expired session', async () => {
    const user = await newUser();
    const old = await createSession(app.connection.db, captureLogs().logger, user.id, 'signed_in', new Date(Date.now() - 31 * 24 * 60 * 60 * 1000));
    await visit('/app', old.token);
    await visit('/app');
    expect(await accessOf(user.id)).toEqual([]);
  });

  it('logs the access at debug level, without the address', async () => {
    const user = await newUser();
    const result = await visit('/app', await tokenFor(app.connection, user), 'GET', '/app');
    expect(result.logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Access recorded', userId: user.id, method: 'GET', route: '/app' }));
    expect(result.logs.raw()).not.toContain(VISITOR_IP);
  });

  it('logs a failed write with the user and route, without the address, and fails the request', async () => {
    const logs = captureLogs();
    const down = connect(unreachableUrl(), logs.logger, { applicationName: 'clientsearch-test', max: 1 });
    const event: Parameters<typeof recordAccess>[1] = { request: new Request(new URL('/app', ORIGIN)), route: { id: '/app' }, locals: localsFor(logs.logger), getClientAddress: () => VISITOR_IP };
    try {
      await expect(recordAccess(down.db, event, 'f0f0f0f0-0000-4000-8000-000000000001')).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    } finally {
      await down.pool.end();
    }
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Access log write failed', userId: 'f0f0f0f0-0000-4000-8000-000000000001', method: 'GET', route: '/app' }));
    expect(logs.raw()).not.toContain(VISITOR_IP);
  });
});

describe('the session cookie', () => {
  it('is HTTP-only, same-site and sent over HTTPS only when the site uses HTTPS, and is cleared with the same settings', async () => {
    const user = await newUser();
    const issued = await createSession(app.connection.db, captureLogs().logger, user.id, 'signed_in', new Date());
    for (const [origin, secure] of [['https://app.clientsearch.example', true], ['http://localhost:4330', false]] as const) {
      const cookies = new CookieJar();
      setSessionCookie(cookies as never, new URL('/app', origin), issued);
      expect(cookies.sets.get('session')).toEqual({ value: issued.token, options: { path: '/', httpOnly: true, sameSite: 'lax', secure, expires: issued.session.expiresAt } });
      clearSessionCookie(cookies as never, new URL('/app', origin));
      expect(cookies.deleted.get('session')).toEqual({ path: '/', httpOnly: true, sameSite: 'lax', secure });
    }
  });
});

describe('routedPath', () => {
  it('decodes escapes as the router does, keeping an escaped % escaped, and gives undefined for a path it cannot decode', () => {
    expect(routedPath('/%73ettings/%61pp')).toBe('/settings/app');
    expect(routedPath('/a%2573/b%25%73')).toBe('/a%2573/b%25s');
    expect(routedPath('/app%E0%A4%A')).toBeUndefined();
  });
});

describe('safeNext', () => {
  it('keeps same-site paths and turns everything else into /app', () => {
    expect(safeNext('/settings/security?x=1')).toBe('/settings/security?x=1');
    for (const value of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', 'app', '/\t/evil.example', '/\n/evil.example', '/.//evil.example', '/%2e//evil.example', '/%2E%2E//evil.example', '/a/..//evil.example', '//[', '//a b']) expect(safeNext(value)).toBe('/app');
  });

  it('never leaves the site, whatever the value', async () => {
    const near = fc.constantFrom('/', '//', '/\\', '\\', '\t', '\n', '\r', ' ', 'evil.example', '@', ':', '%2F', '.', '..', '/./', '/../', '%2e', '?', '#');
    const value = fc.oneof(fc.string(), fc.array(fc.oneof(near, fc.string({ maxLength: 3 })), { maxLength: 8 }).map(parts => parts.join('')));
    await fc.assert(
      fc.property(value, text => {
        const next = safeNext(text);
        expect(next.startsWith('/')).toBe(true);
        expect(new URL(next, ORIGIN).origin).toBe(ORIGIN);
      })
    );
  });
});
