import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkTotp } from '#lib/server/auth/totp-credentials.js';
import { hotp, totpStep } from '#lib/server/auth/totp.js';
import { base32 } from '#lib/server/auth/base32.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { readSession } from '#lib/server/auth/sessions.js';
import { RECENT_SIGN_IN_MESSAGE } from '#lib/server/auth/requests.js';
import { passkeysOf } from '#lib/server/auth/passkeys.js';
import { recoveryCodesLeft } from '#lib/server/auth/recovery-codes.js';
import { businessProfiles, memberships, searches, securityEvents, sessions } from '#lib/server/db/schema.js';
import { SoftwareAuthenticator } from '#lib/server/testing/authenticator.js';
import { ORIGIN, uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { POST as registrationOptions } from '../../api/passkeys/registration/options/+server.js';
import { POST as registration } from '../../api/passkeys/registration/+server.js';
import { POST as authenticationOptions } from '../../api/passkeys/authentication/options/+server.js';
import { POST as authentication } from '../../api/passkeys/authentication/+server.js';
import { actions as twoFactor, load as twoFactorLoad } from '../../signin/two-factor/+page.server.js';
import { load as appLoad } from '../../app/+page.server.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const KEY = Buffer.alloc(32, 5);
const run = (action: (event: never) => unknown, event: unknown) => outcomeOf(() => action(event as never));
const newUser = () => createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
/** The user a session cookie value signs in, or undefined when it signs in no one. */
const signedInAs = async (token: string | undefined) => {
  if (token === undefined) return undefined;
  const valid = await readSession(app.connection.db, captureLogs().logger, token, new Date());
  return valid?.session.stage === 'signed_in' ? valid.user.id : undefined;
};
const eventsOf = (userId: string) => app.connection.db.select().from(securityEvents).where(eq(securityEvents.userId, userId)).orderBy(securityEvents.id);
const lastEvent = async (userId: string) => (await eventsOf(userId)).at(-1);

async function page(token: string, path = '/settings/security') {
  const outcome = await outcomeOf(async () => load((await webEvent(app.connection, path, { token })) as never));
  if (!('data' in outcome)) throw new Error(`load did not return data: ${JSON.stringify(outcome)}`);
  return outcome.data as Exclude<Awaited<ReturnType<typeof load>>, void>;
}

async function enableTotp(token: string, userId: string) {
  expect(await run(actions.totp_start!, await webEvent(app.connection, '/settings/security?/totp_start', { method: 'POST', token }))).toEqual({ data: { started: true } });
  const { pendingTotp } = await page(token);
  if (!pendingTotp) throw new Error(`no authenticator setup is pending for ${userId}`);
  return pendingTotp;
}

function decodeBase32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...text].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
}

describe('security settings', () => {
  it('shows a new user no second factors, and flags a required visit', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    expect(await page(token, '/settings/security?required=1')).toEqual({ email: user.email, admin: false, required: true, factors: { totp: false, passkeys: 0 }, pendingTotp: null, passkeys: [], recoveryCodesLeft: 0, recentSignIn: true });
  });

  it('sets up an authenticator app with a QR code, turns it on with a code, and gives the first recovery codes once', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const pending = await enableTotp(token, user.id);
    expect(pending.qr).toMatch(/^data:image\/svg\+xml/);
    const key = decodeBase32(pending.secret);
    expect(base32(key)).toBe(pending.secret);
    expect(await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: 'abc' } }))).toEqual({ failure: { status: 400, data: { errors: { code: 'Enter the 6-digit code from your app' }, values: { code: 'abc' } } } });
    expect(await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: '000000' === hotp(key, totpStep(new Date())) ? '111111' : '000000' } }))).toMatchObject({ failure: { status: 400, data: { errors: { form: 'That code is wrong. Check the time on your phone and try the newest code.' } } } });
    expect(await lastEvent(user.id)).toMatchObject({ event: 'totp_added', succeeded: false });
    const confirmed = await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: hotp(key, totpStep(new Date())) } }));
    expect(confirmed).toEqual({ data: { totpAdded: true, recoveryCodes: expect.arrayContaining([expect.stringMatching(/^\w{5}-\w{5}$/)]) } });
    expect(((confirmed as { data: { recoveryCodes: string[] } }).data.recoveryCodes)).toHaveLength(10);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'recovery_codes_created', succeeded: true });
    expect(await page(token)).toMatchObject({ factors: { totp: true, passkeys: 0 }, pendingTotp: null, recoveryCodesLeft: 10 });
    expect(await run(actions.totp_start!, await webEvent(app.connection, '/settings/security?/totp_start', { method: 'POST', token }))).toEqual({ failure: { status: 409, data: { errors: { form: 'An authenticator app is already set up. Remove it first.' }, values: {} } } });
    expect(await run(actions.totp_remove!, await webEvent(app.connection, '/settings/security?/totp_remove', { method: 'POST', token }))).toEqual({ data: { totpRemoved: true } });
    expect((await eventsOf(user.id)).slice(-2)).toMatchObject([{ event: 'totp_removed', succeeded: true }, { event: 'recovery_codes_removed', details: { removed: 10 } }]);
    expect(await run(actions.totp_remove!, await webEvent(app.connection, '/settings/security?/totp_remove', { method: 'POST', token }))).toEqual({ failure: { status: 404, data: { errors: { form: 'No authenticator app is set up.' }, values: {} } } });
  });

  it('gives recovery codes for a first passkey only once one is saved', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const added = async () => run(actions.passkey_added!, await webEvent(app.connection, '/settings/security?/passkey_added', { method: 'POST', token }));
    expect(await added()).toEqual({ failure: { status: 400, data: { errors: { form: 'No passkey was added. Try again.' }, values: {} } } });
    expect(await recoveryCodesLeft(app.connection.db, user.id)).toBe(0);
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const options = await (await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token })) as never)).json();
    await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Laptop', response: authenticator.create(options) } })) as never);
    const first = await added();
    expect(first).toEqual({ data: { passkeyAdded: true, recoveryCodes: expect.any(Array) } });
    expect((first as { data: { recoveryCodes: string[] } }).data.recoveryCodes).toHaveLength(10);
    expect(await added()).toEqual({ data: { passkeyAdded: true, recoveryCodes: undefined } });
  });

  it('drops the recovery codes when the last second factor goes, and gives new ones with the next', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const key = decodeBase32((await enableTotp(token, user.id)).secret);
    const now = new Date();
    await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: hotp(key, totpStep(now)) } }));
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const options = await (await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token })) as never)).json();
    await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Laptop', response: authenticator.create(options) } })) as never);
    await run(actions.totp_remove!, await webEvent(app.connection, '/settings/security?/totp_remove', { method: 'POST', token }));
    expect(await recoveryCodesLeft(app.connection.db, user.id)).toBe(10);
    await run(actions.passkey_remove!, await webEvent(app.connection, '/settings/security?/passkey_remove', { method: 'POST', token, form: { id: authenticator.credentialId } }));
    expect(await recoveryCodesLeft(app.connection.db, user.id)).toBe(0);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'recovery_codes_removed', succeeded: true, details: { removed: 10 } });
    const again = decodeBase32((await enableTotp(token, user.id)).secret);
    const confirmed = await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: hotp(again, totpStep(now) + 1) } }));
    expect((confirmed as { data: { recoveryCodes: string[] } }).data.recoveryCodes).toHaveLength(10);
    await run(actions.totp_remove!, await webEvent(app.connection, '/settings/security?/totp_remove', { method: 'POST', token }));
    expect(await recoveryCodesLeft(app.connection.db, user.id)).toBe(0);
  });

  it("refuses a passkey answer made for another user's prompt", async () => {
    const owner = await newUser();
    const other = await newUser();
    const options = await (await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token: await tokenFor(app.connection, owner) })) as never)).json();
    const response = new SoftwareAuthenticator(ORIGIN).create(options);
    const refused = await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token: await tokenFor(app.connection, other), json: { name: 'Laptop', response } })) as never);
    expect([refused.status, await refused.json()]).toEqual([400, { message: 'The passkey prompt expired. Try again.' }]);
    expect(await passkeysOf(app.connection.db, owner.id)).toEqual([]);
    expect(await passkeysOf(app.connection.db, other.id)).toEqual([]);
  });

  it('passes on a request body that fails to arrive instead of calling it bad JSON', async () => {
    const token = await tokenFor(app.connection, await newUser());
    const broken = new ReadableStream({ pull: controller => controller.error(new Error('client went away')) });
    await expect(outcomeOf(async () => registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, body: broken })) as never))).rejects.toThrow('client went away');
  });

  it('makes new recovery codes only for a user with a second factor', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    expect(await run(actions.recovery_create!, await webEvent(app.connection, '/settings/security?/recovery_create', { method: 'POST', token }))).toMatchObject({ failure: { status: 400, data: { errors: { form: 'Add an authenticator app or a passkey first; recovery codes stand in for one.' } } } });
    const pending = await enableTotp(token, user.id);
    await checkTotp(app.connection.db, captureLogs().logger, KEY, user.id, hotp(decodeBase32(pending.secret), totpStep(new Date())), new Date(), false);
    const made = await run(actions.recovery_create!, await webEvent(app.connection, '/settings/security?/recovery_create', { method: 'POST', token }));
    expect((made as { data: { recoveryCodes: string[] } }).data.recoveryCodes).toHaveLength(10);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'recovery_codes_created', succeeded: true });
  });

  it('adds a passkey through the endpoints, lists it, and lets only its owner remove it', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const options = await (await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token })) as never)).json();
    const added = await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Laptop', response: authenticator.create(options) } })) as never);
    expect([added.status, await added.json()]).toEqual([200, { id: authenticator.credentialId, name: 'Laptop' }]);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'passkey_added', succeeded: true, details: { passkeyId: authenticator.credentialId } });
    expect((await page(token)).passkeys).toEqual([{ id: authenticator.credentialId, name: 'Laptop', createdAt: expect.any(String), lastUsedAt: null }]);
    const other = await tokenFor(app.connection, await newUser());
    expect(await run(actions.passkey_remove!, await webEvent(app.connection, '/settings/security?/passkey_remove', { method: 'POST', token: other, form: { id: authenticator.credentialId } }))).toMatchObject({ failure: { status: 404, data: { errors: { form: 'That passkey is not on your account.' } } } });
    expect(await run(actions.passkey_remove!, await webEvent(app.connection, '/settings/security?/passkey_remove', { method: 'POST', token, form: { id: 'not/valid' } }))).toMatchObject({ failure: { status: 400, data: { errors: { id: 'Choose a passkey to remove' } } } });
    expect(await run(actions.passkey_remove!, await webEvent(app.connection, '/settings/security?/passkey_remove', { method: 'POST', token, form: { id: authenticator.credentialId } }))).toEqual({ data: { passkeyRemoved: true } });
    expect(await lastEvent(user.id)).toMatchObject({ event: 'passkey_removed', succeeded: true, details: { passkeyId: authenticator.credentialId } });
  });

  it('refuses a passkey registration without a prompt, with bad JSON or the wrong shape', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const response = new SoftwareAuthenticator(ORIGIN).create({ challenge: 'never-issued', rp: { id: 'app.clientsearch.example', name: 'x' } } as never);
    const refused = await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Laptop', response } })) as never);
    expect([refused.status, await refused.json()]).toEqual([400, { message: 'The passkey prompt expired. Try again.' }]);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'passkey_added', succeeded: false, details: { reason: 'The passkey prompt expired. Try again.' } });
    expect(await outcomeOf(async () => registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, body: '{not json' })) as never))).toEqual({ error: { status: 400, message: 'The request body must be JSON.' } });
    expect(await outcomeOf(async () => registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: '', response: {} } })) as never))).toEqual({ error: { status: 400, message: 'The request body has the wrong shape.' } });
  });

  it('signs out every other device and keeps this one', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    await tokenFor(app.connection, user);
    await tokenFor(app.connection, user);
    expect(await run(actions.signout_everywhere!, await webEvent(app.connection, '/settings/security?/signout_everywhere', { method: 'POST', token }))).toEqual({ data: { signedOutOthers: 2 } });
    expect(await app.connection.db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(1);
    expect(await lastEvent(user.id)).toMatchObject({ event: 'sign_out_everywhere', succeeded: true, details: { sessionsEnded: 2 } });
  });
});

describe('changes to two-factor sign-in need a recent sign-in', () => {
  const MINUTE = 60_000;
  const signedInAt = new Date('2026-12-19T10:00:00Z');
  const at = (ms: number) => vi.setSystemTime(new Date(signedInAt.getTime() + ms));
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A user and a session that signed in at signedInAt, with the clock then moved on by `age`. */
  async function signedInAgo(age: number) {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    at(age);
    return { user, token };
  }
  const post = (action: string, token: string, form?: Record<string, string>) => webEvent(app.connection, `/settings/security?/${action}`, { method: 'POST', token, form });
  const refused = { failure: { status: 403, data: { errors: { form: RECENT_SIGN_IN_MESSAGE }, values: {} } } };

  it('allows a change exactly 15 minutes after signing in and refuses it a millisecond later, saying why on the page', async () => {
    const fresh = await signedInAgo(15 * MINUTE);
    expect((await page(fresh.token)).recentSignIn).toBe(true);
    expect(await run(actions.totp_start!, await post('totp_start', fresh.token))).toEqual({ data: { started: true } });
    const stale = await signedInAgo(15 * MINUTE + 1);
    expect((await page(stale.token)).recentSignIn).toBe(false);
    const logs = captureLogs();
    const event = await post('totp_start', stale.token);
    event.locals.log = logs.logger;
    expect(await run(actions.totp_start!, event)).toEqual(refused);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Change refused: the sign-in is older than 15 minutes', userId: stale.user.id, signedInAt: signedInAt.toISOString() }));
    expect((await page(stale.token)).pendingTotp).toBeNull();
  });

  it('refuses every change of factors and recovery codes from an old sign-in, and changes nothing', async () => {
    const { user, token } = await signedInAgo(0);
    const pending = await enableTotp(token, user.id);
    const key = decodeBase32(pending.secret);
    expect(await run(actions.totp_confirm!, await post('totp_confirm', token, { code: hotp(key, totpStep(new Date())) }))).toMatchObject({ data: { totpAdded: true } });
    const before = await page(token);
    at(16 * MINUTE);
    for (const [action, form] of [['totp_start'], ['totp_confirm', { code: '123456' }], ['totp_remove'], ['passkey_added'], ['passkey_remove', { id: 'abc' }], ['recovery_create']] as const) {
      expect(await run(actions[action]!, await post(action, token, form))).toEqual(refused);
    }
    expect(await page(token)).toEqual({ ...before, recentSignIn: false });
  });

  it('refuses to start or finish adding a passkey from an old sign-in', async () => {
    const { user, token } = await signedInAgo(16 * MINUTE);
    const options = await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token })) as never);
    expect(options.status).toBe(403);
    expect(await options.json()).toEqual({ message: RECENT_SIGN_IN_MESSAGE });
    const finish = await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Laptop', response: {} } })) as never);
    expect(finish.status).toBe(403);
    expect(await finish.json()).toEqual({ message: RECENT_SIGN_IN_MESSAGE });
    expect(await passkeysOf(app.connection.db, user.id)).toEqual([]);
  });

  it('still signs out every other device from an old sign-in', async () => {
    const { user, token } = await signedInAgo(0);
    const other = await tokenFor(app.connection, user);
    at(16 * MINUTE);
    expect(await run(actions.signout_everywhere!, await post('signout_everywhere', token))).toEqual({ data: { signedOutOthers: 1 } });
    expect(await signedInAs(other)).toBeUndefined();
  });
});

describe('second-factor sign-in', () => {
  async function userWithPasskey() {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const options = await (await registrationOptions((await webEvent(app.connection, '/api/passkeys/registration/options', { method: 'POST', token })) as never)).json();
    await registration((await webEvent(app.connection, '/api/passkeys/registration', { method: 'POST', token, json: { name: 'Key', response: authenticator.create(options) } })) as never);
    return { user, authenticator };
  }

  it('lists the factors and completes with a passkey, setting a new cookie and going to next', async () => {
    const { user, authenticator } = await userWithPasskey();
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    expect(await outcomeOf(async () => twoFactorLoad((await webEvent(app.connection, '/signin/two-factor', { token: waiting })) as never))).toEqual({ data: { factors: { totp: false, passkeys: 1 } } });
    const options = await (await authenticationOptions((await webEvent(app.connection, '/api/passkeys/authentication/options', { method: 'POST', token: waiting })) as never)).json();
    const offSite = await webEvent(app.connection, '/api/passkeys/authentication', { method: 'POST', token: waiting, json: { response: authenticator.get(options), next: '//evil.example/' } });
    const kept = await authentication(offSite as never);
    expect([kept.status, await kept.json()]).toEqual([200, { location: '/app' }]);
    const again = await tokenFor(app.connection, user, 'second_factor');
    const retry = await (await authenticationOptions((await webEvent(app.connection, '/api/passkeys/authentication/options', { method: 'POST', token: again })) as never)).json();
    const event = await webEvent(app.connection, '/api/passkeys/authentication', { method: 'POST', token: again, json: { response: authenticator.get(retry), next: '/settings/security' } });
    const answer = await authentication(event as never);
    expect([answer.status, await answer.json()]).toEqual([200, { location: '/settings/security' }]);
    expect(await signedInAs(event.cookies.sets.get('session')?.value)).toBe(user.id);
  });

  it('answers a wrong passkey with its reason and ends the step after five failures', async () => {
    const { user, authenticator } = await userWithPasskey();
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const event = await webEvent(app.connection, '/api/passkeys/authentication', { method: 'POST', token: waiting, json: { response: authenticator.get({ challenge: 'stale', rpId: 'app.clientsearch.example' } as never), next: null } });
      const answer = await authentication(event as never);
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ message: attempt < 5 ? 'The passkey prompt expired. Try again.' : 'Too many wrong attempts. Sign in again.' });
      if (attempt === 5) expect(event.cookies.deleted.has('session')).toBe(true);
    }
  });

  it('completes with a recovery code, refuses a malformed or wrong code, and restarts after five', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const pending = await enableTotp(token, user.id);
    const key = decodeBase32(pending.secret);
    const confirmed = await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: hotp(key, totpStep(new Date())) } }));
    const [code = ''] = (confirmed as { data: { recoveryCodes: string[] } }).data.recoveryCodes;
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    expect(await run(twoFactor.totp!, await webEvent(app.connection, '/signin/two-factor?/totp', { method: 'POST', token: waiting, form: { code: '12' } }))).toMatchObject({ failure: { status: 400, data: { errors: { code: 'Enter the 6-digit code from your app' } } } });
    expect(await run(twoFactor.recovery!, await webEvent(app.connection, '/signin/two-factor?/recovery', { method: 'POST', token: waiting, form: { code: '' } }))).toMatchObject({ failure: { status: 400, data: { errors: { code: 'Enter one of your recovery codes' } } } });
    expect(await run(twoFactor.recovery!, await webEvent(app.connection, '/signin/two-factor?/recovery', { method: 'POST', token: waiting, form: { code: 'wrong-codes' } }))).toMatchObject({ failure: { status: 400, data: { errors: { form: 'That recovery code is wrong or was already used.' } } } });
    const event = await webEvent(app.connection, '/signin/two-factor?/recovery&next=%2Fapp', { method: 'POST', token: waiting, form: { code } });
    expect(await run(twoFactor.recovery!, event)).toEqual({ redirect: { status: 303, location: '/app' } });
    expect(await signedInAs(event.cookies.sets.get('session')?.value)).toBe(user.id);
    const again = await tokenFor(app.connection, user, 'second_factor');
    let last: unknown;
    let attemptEvent = await webEvent(app.connection, '/signin/two-factor?/totp', { method: 'POST', token: again, form: { code: '000000' } });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      attemptEvent = await webEvent(app.connection, '/signin/two-factor?/totp', { method: 'POST', token: again, form: { code: '000000' } });
      expect(attemptEvent.cookies.deleted.has('session')).toBe(false);
      last = await run(twoFactor.totp!, attemptEvent);
    }
    expect(last).toEqual({ redirect: { status: 303, location: '/signin?notice=restart' } });
    expect(attemptEvent.cookies.deleted.has('session')).toBe(true);
  });

  it('completes with an authenticator code', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const key = decodeBase32((await enableTotp(token, user.id)).secret);
    const now = new Date();
    await run(actions.totp_confirm!, await webEvent(app.connection, '/settings/security?/totp_confirm', { method: 'POST', token, form: { code: hotp(key, totpStep(now) - 1) } }));
    const waiting = await tokenFor(app.connection, user, 'second_factor');
    expect(await run(twoFactor.totp!, await webEvent(app.connection, `/signin/two-factor?/totp&${new URLSearchParams({ next: 'https://evil.example/' })}`, { method: 'POST', token: waiting, form: { code: hotp(key, totpStep(now)) } }))).toEqual({ redirect: { status: 303, location: '/app' } });
    const next = await tokenFor(app.connection, user, 'second_factor');
    expect(await run(twoFactor.totp!, await webEvent(app.connection, `/signin/two-factor?/totp&${new URLSearchParams({ next: '/settings/security' })}`, { method: 'POST', token: next, form: { code: hotp(key, totpStep(now) + 1) } }))).toEqual({ redirect: { status: 303, location: '/settings/security' } });
  });
});

describe('the app home', () => {
  it("shows only the user's own workspace, and what its owner has yet to do: the business profile, then a search", async () => {
    const [user, other] = [await newUser(), await newUser()];
    const { db } = app.connection;
    const shown = async (who: User) => (await outcomeOf(async () => appLoad((await webEvent(app.connection, '/app', { token: await tokenFor(app.connection, who) })) as never))) as { data: { email: string; workspaces: { id: string; name: string; toDo: string | null }[] } };
    const first = await shown(user);
    expect(first).toEqual({ data: { email: user.email, workspaces: [{ id: expect.any(String), name: 'My workspace', toDo: 'business' }] } });
    const workspaceId = first.data.workspaces[0]!.id;
    await db.insert(businessProfiles).values({ workspaceId, industry: 'Pools', services: 'Pools', portfolio: [], updatedAt: new Date() });
    const addSearch = (workspaceId: string) => db.insert(searches).values({ workspaceId, name: 'Pools', phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: new Date() });
    await addSearch((await shown(other)).data.workspaces[0]!.id);
    const toDo = async (who: User) => new Map((await shown(who)).data.workspaces.map(each => [each.id, each.toDo])).get(workspaceId);
    expect(await toDo(user)).toBe('search');
    // A member of the workspace can do neither.
    await db.insert(memberships).values({ workspaceId, userId: other.id, role: 'member' });
    expect(await toDo(other)).toBeNull();
    expect((await shown(other)).data.workspaces.map(each => each.toDo).toSorted()).toEqual(['business', null]);
    await addSearch(workspaceId);
    expect(await toDo(user)).toBeNull();
  });
});
