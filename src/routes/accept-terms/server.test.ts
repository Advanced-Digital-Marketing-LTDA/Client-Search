import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, type User } from '#lib/server/auth/users.js';
import { securityEvents, users } from '#lib/server/db/schema.js';
import { LEGAL_VERSION } from '#lib/server/legal.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const run = (action: Run, event: unknown) => outcomeOf(() => action(event as never));
const accept = actions.default as Run;
const newUser = () => createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const userRow = async (user: User) => (await app.connection.db.select().from(users).where(eq(users.id, user.id)))[0]!;
const acceptances = (user: User) =>
  app.connection.db
    .select()
    .from(securityEvents)
    .where(and(eq(securityEvents.userId, user.id), eq(securityEvents.event, 'terms_accepted')));
const post = async (user: User | undefined, form: Record<string, string>, path = '/accept-terms') =>
  webEvent(app.connection, path, { method: 'POST', form, token: user ? await tokenFor(app.connection, user) : undefined });
const BOTH = { adult: 'on', accept: 'on', version: LEGAL_VERSION };

describe('the accept-terms page', () => {
  it('shows the current version and where the user goes next, only to a same-site path', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    expect(await run(load as Run, await webEvent(app.connection, '/accept-terms?next=%2Fsettings%2Fsecurity', { token }))).toEqual({ data: { version: LEGAL_VERSION, next: '/settings/security', accepted: null } });
    expect(await run(load as Run, await webEvent(app.connection, '/accept-terms?next=%2F%2Fevil.example', { token }))).toEqual({ data: { version: LEGAL_VERSION, next: '/app', accepted: null } });
  });

  it('never sends the user back to this page after it, so it can’t loop', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    for (const next of ['/accept-terms', '/accept-terms?next=%2Fapp', '/accept-terms/', '/accept-terms//#top']) {
      expect(await run(load as Run, await webEvent(app.connection, `/accept-terms?next=${encodeURIComponent(next)}`, { token }))).toMatchObject({ data: { next: '/app' } });
    }
    expect(await run(accept, await post(user, { ...BOTH, next: '/accept-terms?next=%2Fapp' }))).toEqual({ redirect: { status: 303, location: '/app' } });
    expect(await run(load as Run, await webEvent(app.connection, '/accept-terms?next=%2Faccept-terms', { token }))).toEqual({ redirect: { status: 303, location: '/app' } });
    expect(await run(load as Run, await webEvent(app.connection, '/accept-terms?next=%2Faccept-terms-help', { token }))).toEqual({ redirect: { status: 303, location: '/accept-terms-help' } });
  });

  it('reads a next path made of many slashes in linear time', async () => {
    const token = await tokenFor(app.connection, await newUser());
    const next = `/a${'/'.repeat(100_000)}b`;
    const started = performance.now();
    expect(await run(load as Run, await webEvent(app.connection, `/accept-terms?next=${encodeURIComponent(next)}`, { token }))).toMatchObject({ data: { next } });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('tells a user who accepted an older version that the terms changed', async () => {
    const user = await newUser();
    await app.connection.db.update(users).set({ legalVersion: '2000-01-01', legalAcceptedAt: new Date() }).where(eq(users.id, user.id));
    expect(await run(load as Run, await webEvent(app.connection, '/accept-terms', { token: await tokenFor(app.connection, user) }))).toEqual({ data: { version: LEGAL_VERSION, next: '/app', accepted: '2000-01-01' } });
  });

  it('sends a user who already accepted the current version straight on', async () => {
    const user = await newUser();
    expect(await run(accept, await post(user, BOTH))).toMatchObject({ redirect: { location: '/app' } });
    const event = await webEvent(app.connection, '/accept-terms?next=%2Fsettings%2Fsecurity', { token: await tokenFor(app.connection, user) });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await run(load as Run, event)).toEqual({ redirect: { status: 303, location: '/settings/security' } });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Terms already accepted; sent on', userId: user.id }]);
  });

  it('records the acceptance and sends the user where they were going', async () => {
    const user = await newUser();
    const event = await post(user, { ...BOTH, next: '/settings/security?tab=passkeys' }, '/accept-terms');
    expect(await run(accept, event)).toEqual({ redirect: { status: 303, location: '/settings/security?tab=passkeys' } });
    expect(await userRow(user)).toMatchObject({ legalVersion: LEGAL_VERSION, legalAcceptedAt: expect.any(Date) });
    expect(await acceptances(user)).toMatchObject([{ succeeded: true, details: { version: LEGAL_VERSION } }]);
    expect(await run(accept, await post(user, { ...BOTH, next: 'https://evil.example/' }))).toEqual({ redirect: { status: 303, location: '/app' } });
  });

  it('refuses without both confirmations, saying which is missing, and records nothing', async () => {
    const user = await newUser();
    expect(await run(accept, await post(user, { accept: 'on', next: '/app' }))).toEqual({ failure: { status: 400, data: { errors: { adult: 'Confirm that you are 18 or older.' }, values: { adult: '', accept: 'on', next: '/app', version: '' } } } });
    expect(await run(accept, await post(user, { adult: 'on' }))).toEqual({ failure: { status: 400, data: { errors: { accept: 'Accept the terms and confirm you have read the privacy policy.' }, values: { adult: 'on', accept: '', next: '', version: '' } } } });
    expect(await run(accept, await post(user, { adult: 'yes', accept: 'true' }))).toMatchObject({ failure: { status: 400, data: { errors: { adult: 'Confirm that you are 18 or older.', accept: 'Accept the terms and confirm you have read the privacy policy.' } } } });
    expect(await userRow(user)).toMatchObject({ legalVersion: null, legalAcceptedAt: null });
    expect(await acceptances(user)).toEqual([]);
  });

  it('refuses a form for a version that is no longer current, and records nothing', async () => {
    const user = await newUser();
    const event = await post(user, { ...BOTH, version: '2000-01-01', next: '/app' });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await run(accept, event)).toEqual({
      failure: { status: 409, data: { errors: { form: `The terms changed to version ${LEGAL_VERSION} while this page was open. Read them again and accept the current version.` }, values: {} } }
    });
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Terms acceptance refused: the form was for another version', userId: user.id, shown: '2000-01-01', current: LEGAL_VERSION }]);
    expect(await run(accept, await post(user, { adult: 'on', accept: 'on', next: '/app' }))).toMatchObject({ failure: { status: 409 } });
    expect(await acceptances(user)).toEqual([]);
  });

  it('refuses to run for a signed-out visitor', async () => {
    await expect(run(load as Run, await webEvent(app.connection, '/accept-terms'))).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    await expect(run(accept, await post(undefined, BOTH))).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
  });

  it('records the acceptance for the signed-in user only', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await run(accept, await post(user, BOTH));
    expect(await userRow(other)).toMatchObject({ legalVersion: null });
    expect(await acceptances(other)).toEqual([]);
  });
});
