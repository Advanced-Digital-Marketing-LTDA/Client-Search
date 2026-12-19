import type { RequestEvent } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, uniqueEmail } from '../testing/auth.js';
import { captureLogs } from '../testing/log-capture.js';
import { ADMIN_EMAIL, CookieJar, startWebApp, tokenFor, type WebApp } from '../testing/web.js';
import { localsFor } from '../testing/request-event.js';
import { createAuthHandle, safeNext } from './guard.js';
import { createSession } from './sessions.js';
import { startTotpSetup, checkTotp } from './totp-credentials.js';
import { hotp, totpStep } from './totp.js';
import { createUser, findUserByEmail } from './users.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const handle = () => createAuthHandle(() => app.connection.db, () => [ADMIN_EMAIL]);

async function visit(path: string, token?: string, method = 'GET') {
  const cookies = new CookieJar();
  if (token !== undefined) cookies.values.set('session', token);
  const logs = captureLogs();
  const event = { url: new URL(path, ORIGIN), request: new Request(new URL(path, ORIGIN), { method }), cookies, locals: localsFor(logs.logger) } as unknown as RequestEvent;
  let resolved = false;
  const response = await handle()({ event, resolve: async () => ((resolved = true), new Response('page')) });
  return { status: response.status, location: response.headers.get('location'), resolved, cookies, locals: event.locals, logs };
}

const newUser = (email = uniqueEmail()) => createUser(app.connection.db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());

describe('the auth hook', () => {
  it('sends a signed-out visitor of each protected path to sign in, keeping the path and query', async () => {
    for (const path of ['/app', '/app/finds?page=2', '/settings', '/settings/security', '/api/passkeys/registration', '/api/passkeys/registration/options']) {
      expect(await visit(path, undefined, 'POST')).toMatchObject({ status: 303, location: `/signin?${new URLSearchParams({ next: path })}`, resolved: false });
    }
  });

  it('lets anyone reach public pages, and leaves look-alike paths public', async () => {
    for (const path of ['/', '/signin', '/signup', '/application', '/settingsx', '/healthz']) expect(await visit(path)).toMatchObject({ status: 200, resolved: true });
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
    expect(await visit('/api/passkeys/authentication/options', await tokenFor(app.connection, user), 'POST')).toMatchObject({ status: 303, location: '/app' });
  });

  it('sends an admin without two-factor sign-in to set it up, and lets them in once they have it', async () => {
    const admin = (await findUserByEmail(app.connection.db, ADMIN_EMAIL)) ?? (await newUser(ADMIN_EMAIL));
    const token = await tokenFor(app.connection, admin);
    const sent = await visit('/app', token);
    expect(sent).toMatchObject({ status: 303, location: '/settings/security?required=1' });
    expect(sent.logs.lines()).toMatchObject([{ msg: 'Admin sent to set up two-factor sign-in', userId: admin.id }]);
    expect(await visit('/settings/security', token)).toMatchObject({ status: 200, resolved: true });
    const key = await startTotpSetup(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), admin.id);
    await checkTotp(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), admin.id, hotp(key, totpStep(new Date())), new Date(), false);
    expect(await visit('/app', token)).toMatchObject({ status: 200, resolved: true });
  });
});

describe('safeNext', () => {
  it('keeps same-site paths and turns everything else into /app', () => {
    expect(safeNext('/settings/security?x=1')).toBe('/settings/security?x=1');
    for (const value of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', 'app']) expect(safeNext(value)).toBe('/app');
  });
});
