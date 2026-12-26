import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { passkeys, securityEvents, sessions, totpCredentials, webauthnChallenges } from '../db/schema.js';
import { SoftwareAuthenticator } from '../testing/authenticator.js';
import { authDeps, ORIGIN, startTotp, uniqueEmail } from '../testing/auth.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { openAccountLock, untilBlockedOrDone } from '../testing/locks.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { secondFactorWithPasskey, secondFactorWithRecoveryCode, secondFactorWithTotp } from './flows.js';
import { authenticationOptions, CHALLENGE_LIFETIME_MS, checked, finishAuthentication, finishRegistration, passkeysOf, registrationOptions, relyingPartyFor, removePasskey } from './passkeys.js';
import { recoveryCodesLeft, removeRecoveryCodes, replaceRecoveryCodes, useRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from './recovery-codes.js';
import { completeSecondFactor, createSession, endAllSessions, endSession, failSecondFactor, readSession, SECOND_FACTOR_ATTEMPTS, type Session } from './sessions.js';
import { checkTotp, pendingTotpKey, removeTotp, startTotpSetup } from './totp-credentials.js';
import { hotp, totpStep } from './totp.js';
import { createUser, hasSecondFactor, secondFactorsOf } from './users.js';

const { db, pool } = appConnection();
/** A pool of its own for watching lock waits, so it never queues behind the connections a test holds. */
const observer = appConnection();
let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher();
});
afterAll(async () => {
  await catcher.close();
  await pool.end();
  await observer.pool.end();
});

const KEY = Buffer.alloc(32, 9);
const rp = relyingPartyFor(ORIGIN);
const quiet = () => captureLogs().logger;
const deps = (now = new Date()) => authDeps(db, captureLogs(), catcher, now);

async function newUser() {
  return createUser(db, quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
}

async function waiting(userId: string, now = new Date()): Promise<Session> {
  return (await createSession(db, quiet(), userId, 'second_factor', now)).session;
}

async function withTotp(now = new Date()) {
  const user = await newUser();
  const key = await startTotp(db, quiet(), KEY, user.id);
  expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now) - 1), now, false)).toBe(true);
  return { user, key };
}

async function withPasskey(now = new Date()) {
  const user = await newUser();
  const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
  const authenticator = new SoftwareAuthenticator(ORIGIN);
  const outcome = await finishRegistration(db, quiet(), rp, session, user, authenticator.create(await registrationOptions(db, quiet(), rp, session, user, now)), 'Laptop', now);
  expect(outcome.ok).toBe(true);
  return { user, authenticator };
}

describe('authenticator apps', () => {
  it('stores the secret encrypted and counts it only once a code confirms it', async () => {
    const user = await newUser();
    const key = await startTotp(db, quiet(), KEY, user.id);
    const row = await db.query.totpCredentials.findFirst({ where: eq(totpCredentials.userId, user.id) });
    expect(row?.secret.includes(key)).toBe(false);
    expect(await pendingTotpKey(db, KEY, user.id)).toEqual(key);
    expect(await secondFactorsOf(db, user.id)).toEqual({ totp: false, passkeys: 0 });
    const now = new Date();
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now)), now, true)).toBe(false);
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now)), now, false)).toBe(true);
    expect(await secondFactorsOf(db, user.id)).toEqual({ totp: true, passkeys: 0 });
    expect(await pendingTotpKey(db, KEY, user.id)).toBeUndefined();
    expect(await db.query.totpCredentials.findFirst({ where: eq(totpCredentials.userId, user.id) })).toMatchObject({ confirmedAt: now, lastUsedStep: totpStep(now) });
  });

  it('restarting setup replaces an unconfirmed secret but never a confirmed one', async () => {
    const user = await newUser();
    const first = await startTotp(db, quiet(), KEY, user.id);
    const second = await startTotp(db, quiet(), KEY, user.id);
    expect(second.equals(first)).toBe(false);
    expect(await pendingTotpKey(db, KEY, user.id)).toEqual(second);
    const { user: confirmed } = await withTotp();
    expect(await startTotpSetup(db, quiet(), KEY, confirmed.id)).toBeUndefined();
    expect(await secondFactorsOf(db, confirmed.id)).toEqual({ totp: true, passkeys: 0 });
  });

  it('does not confirm a secret that a restarted setup put in place after the code was checked', async () => {
    const user = await newUser();
    const first = await startTotp(db, quiet(), KEY, user.id);
    let second: Buffer | undefined;
    // The real database, with setup restarted in another tab between reading the secret and recording the code.
    const restartingSetup = Object.create(db, {
      query: {
        value: {
          totpCredentials: {
            findFirst: async (...args: Parameters<typeof db.query.totpCredentials.findFirst>) => {
              const row = await db.query.totpCredentials.findFirst(...args);
              second = await startTotp(db, quiet(), KEY, user.id);
              return row;
            }
          }
        }
      }
    }) as typeof db;
    const now = new Date();
    expect(await checkTotp(restartingSetup, quiet(), KEY, user.id, hotp(first, totpStep(now)), now, false)).toBe(false);
    expect(await secondFactorsOf(db, user.id)).toEqual({ totp: false, passkeys: 0 });
    expect(await pendingTotpKey(db, KEY, user.id)).toEqual(second);
  });

  it('refuses a replayed code, a code for no secret, and works again after removal and a new setup', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    const code = hotp(key, totpStep(now));
    expect(await checkTotp(db, quiet(), KEY, user.id, code, now, true)).toBe(true);
    expect(await checkTotp(db, quiet(), KEY, user.id, code, now, true)).toBe(false);
    expect(await removeTotp(db, quiet(), user.id)).toBe(true);
    expect(await removeTotp(db, quiet(), user.id)).toBe(false);
    expect(await checkTotp(db, quiet(), KEY, user.id, code, now, true)).toBe(false);
    expect(await hasSecondFactor(db, user.id)).toBe(false);
  });

  it('lets only one of two requests with the same code win', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    const code = hotp(key, totpStep(now) + 1);
    const results = await Promise.all([checkTotp(db, quiet(), KEY, user.id, code, now, true), checkTotp(db, quiet(), KEY, user.id, code, now, true)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('refuses a code whose step another request used while this one was checking it', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    const step = totpStep(now) + 1;
    const other = appConnection();
    const rival = await other.pool.connect();
    try {
      await rival.query('begin');
      await rival.query('update totp_credentials set last_used_step = $1 where user_id = $2', [step, user.id]);
      const logs = captureLogs();
      const checking = checkTotp(db, logs.logger, KEY, user.id, hotp(key, step), now, true);
      const waitingOnLock = async () => (await other.pool.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%totp_credentials%'")).rows[0]?.n;
      await expect.poll(waitingOnLock).toBe(1);
      await rival.query('commit');
      expect(await checking).toBe(false);
      expect(logs.lines()).toMatchObject([{ msg: 'Authenticator code checked', userId: user.id, accepted: false }]);
    } finally {
      rival.release();
      await other.pool.end();
    }
  });

  it('refuses a code from a step before the last one used', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now) + 1), now, true)).toBe(true);
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now)), now, true)).toBe(false);
  });

  it('names the key when a stored secret no longer decrypts', async () => {
    const { user } = await withTotp();
    const logs = captureLogs();
    await expect(checkTotp(db, logs.logger, Buffer.alloc(32, 1), user.id, '000000', new Date(), true)).rejects.toMatchObject({
      message: `The authenticator secret could not be decrypted; TOTP_ENCRYPTION_KEY may have changed (user ${user.id})`,
      cause: expect.objectContaining({ message: 'Unsupported state or unable to authenticate data' })
    });
    const pending = await newUser();
    await startTotp(db, quiet(), KEY, pending.id);
    await expect(pendingTotpKey(db, Buffer.alloc(32, 1), pending.id)).rejects.toThrow('TOTP_ENCRYPTION_KEY may have changed');
  });

  it('signs in with a current code, swapping the waiting session for a new one', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    const session = await waiting(user.id, now);
    const result = await secondFactorWithTotp(deps(now), KEY, session, hotp(key, totpStep(now)));
    if (result.kind !== 'signed_in') throw new Error(`expected sign-in, got ${result.kind}`);
    expect(result.issued.session).toMatchObject({ userId: user.id, stage: 'signed_in' });
    expect(result.issued.session.id).not.toBe(session.id);
    expect(await db.select().from(sessions).where(eq(sessions.id, session.id))).toEqual([]);
  });
});

describe('second-factor attempts', () => {
  it('allows five wrong answers, then ends the waiting session', async () => {
    const { user } = await withTotp();
    let session = await waiting(user.id);
    for (let attempt = 1; attempt < SECOND_FACTOR_ATTEMPTS; attempt += 1) {
      expect(await secondFactorWithTotp(deps(), KEY, session, '000000')).toEqual({ kind: 'wrong', reason: 'That code is wrong or was already used.' });
      session = { ...session, secondFactorFailures: attempt };
    }
    expect(await secondFactorWithTotp(deps(), KEY, session, '000000')).toEqual({ kind: 'restart' });
    expect(await db.select().from(sessions).where(eq(sessions.id, session.id))).toEqual([]);
  });

  it('counts wrong answers sent at the same time, so six at once end the session', async () => {
    const { user } = await withTotp();
    const session = await waiting(user.id);
    const results = await Promise.all(Array.from({ length: SECOND_FACTOR_ATTEMPTS + 1 }, () => secondFactorWithTotp(deps(), KEY, session, '000000')));
    const kinds = results.map(result => result.kind);
    expect(kinds.filter(kind => kind === 'wrong')).toHaveLength(SECOND_FACTOR_ATTEMPTS - 1);
    expect(kinds.filter(kind => kind === 'restart')).toHaveLength(2);
    expect(await db.select().from(sessions).where(eq(sessions.id, session.id))).toEqual([]);
  });

  it('signs in only once when two right answers arrive together; the other must sign in again', async () => {
    const user = await newUser();
    const [first = '', second = ''] = await replaceRecoveryCodes(db, quiet(), user.id);
    const session = await waiting(user.id);
    const results = await Promise.all([secondFactorWithRecoveryCode(deps(), session, first), secondFactorWithRecoveryCode(deps(), session, second)]);
    expect(results.map(result => result.kind).sort()).toEqual(['restart', 'signed_in']);
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(1);
  });

  it('finishes the step without deadlocking when signing out everywhere ends its waiting session', async () => {
    const user = await newUser();
    const session = await waiting(user.id);
    const signingOut = await openAccountLock(db, user.id);
    let settled = false;
    const completing = completeSecondFactor(db, quiet(), session, new Date()).finally(() => (settled = true));
    await untilBlockedOrDone(observer.db, () => settled);
    await signingOut.tx.delete(sessions).where(eq(sessions.userId, user.id));
    await signingOut.commit();
    expect(await completing).toBeUndefined();
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
  });
});

describe('recovery codes', () => {
  it('leaves exactly one set when replacements overlap, so codes from an earlier set stop working', async () => {
    const user = await newUser();
    const sets = await Promise.all(Array.from({ length: 4 }, () => replaceRecoveryCodes(db, quiet(), user.id)));
    expect(await recoveryCodesLeft(db, user.id)).toBe(RECOVERY_CODE_COUNT);
    const working = [];
    for (const set of sets) if (await useRecoveryCode(db, quiet(), user.id, set[0] ?? '', new Date())) working.push(set);
    expect(working).toHaveLength(1);
  });

  it('makes ten distinct codes stored only as hashes, each usable once, typed with or without the dash', async () => {
    const user = await newUser();
    const codes = await replaceRecoveryCodes(db, quiet(), user.id);
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    const raw = JSON.stringify(await db.query.recoveryCodes.findMany());
    for (const code of codes) expect(raw).not.toContain(normalizeRecoveryCode(code));
    const [first = '', second = ''] = codes;
    expect(await useRecoveryCode(db, quiet(), user.id, ` ${first.toUpperCase().replace('-', ' ')} `, new Date())).toBe(true);
    expect(await useRecoveryCode(db, quiet(), user.id, first, new Date())).toBe(false);
    expect(await recoveryCodesLeft(db, user.id)).toBe(9);
    expect(await useRecoveryCode(db, quiet(), (await newUser()).id, second, new Date())).toBe(false);
    await replaceRecoveryCodes(db, quiet(), user.id);
    expect(await useRecoveryCode(db, quiet(), user.id, second, new Date())).toBe(false);
    expect(await recoveryCodesLeft(db, user.id)).toBe(10);
  });

  it('completes the second factor with an unused code', async () => {
    const { user } = await withTotp();
    const [code = ''] = await replaceRecoveryCodes(db, quiet(), user.id);
    expect((await secondFactorWithRecoveryCode(deps(), await waiting(user.id), code)).kind).toBe('signed_in');
    expect(await secondFactorWithRecoveryCode(deps(), await waiting(user.id), code)).toEqual({ kind: 'wrong', reason: 'That recovery code is wrong or was already used.' });
  });
});

describe('passkeys', () => {
  it('registers a passkey for the user and counts it as a second factor', async () => {
    const { user, authenticator } = await withPasskey();
    expect(await passkeysOf(db, user.id)).toMatchObject([{ id: authenticator.credentialId, name: 'Laptop', counter: 0, transports: ['internal'] }]);
    expect(await secondFactorsOf(db, user.id)).toEqual({ totp: false, passkeys: 1 });
  });

  it('offers registration excluding passkeys the user already has', async () => {
    const { user, authenticator } = await withPasskey();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', new Date())).session;
    const options = await registrationOptions(db, quiet(), rp, session, user, new Date());
    expect(options).toMatchObject({ rp: { name: 'ClientSearch', id: 'app.clientsearch.example' }, user: { name: user.email }, attestation: 'none', excludeCredentials: [{ id: authenticator.credentialId }] });
  });

  it('refuses a registration from another origin, with no challenge, or after the challenge expired', async () => {
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const options = await registrationOptions(db, quiet(), rp, session, user, now);
    const logs = captureLogs();
    expect(await finishRegistration(db, logs.logger, rp, session, user, authenticator.create(options, 'https://evil.example'), 'x', now)).toEqual({ ok: false, reason: 'That passkey could not be checked. Try again.' });
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Passkey registration was refused', userId: user.id }]);
    expect(await finishRegistration(db, quiet(), rp, session, user, authenticator.create(options), 'x', now)).toEqual({ ok: false, reason: 'The passkey prompt expired. Try again.' });
    const later = await registrationOptions(db, quiet(), rp, session, user, now);
    expect(await finishRegistration(db, quiet(), rp, session, user, authenticator.create(later), 'x', new Date(now.getTime() + CHALLENGE_LIFETIME_MS))).toEqual({ ok: false, reason: 'The passkey prompt expired. Try again.' });
    expect(await passkeysOf(db, user.id)).toEqual([]);
  });

  it('signs in with the passkey, records the new counter, and refuses a replayed signature', async () => {
    const { user, authenticator } = await withPasskey();
    const session = await waiting(user.id);
    const options = await authenticationOptions(db, quiet(), rp, session, new Date());
    expect(options.allowCredentials).toMatchObject([{ id: authenticator.credentialId }]);
    const response = authenticator.get(options);
    const now = new Date();
    expect(await finishAuthentication(db, quiet(), rp, session, response, now)).toEqual({ ok: true, passkey: expect.objectContaining({ id: authenticator.credentialId, userId: user.id, counter: 1, lastUsedAt: now }) });
    expect(await passkeysOf(db, user.id)).toMatchObject([{ counter: 1, lastUsedAt: now }]);
    const again = await waiting(user.id);
    await authenticationOptions(db, quiet(), rp, again, new Date());
    expect(await secondFactorWithPasskey(deps(), rp, again, response)).toEqual({ kind: 'wrong', reason: 'That passkey could not be checked. Try again.' });
  });

  it("refuses another user's passkey and a sign-in without an open challenge", async () => {
    const { user } = await withPasskey();
    const { authenticator: theirs } = await withPasskey();
    const session = await waiting(user.id);
    const options = await authenticationOptions(db, quiet(), rp, session, new Date());
    expect(await secondFactorWithPasskey(deps(), rp, session, theirs.get(options))).toEqual({ kind: 'wrong', reason: 'That passkey is not set up for this account.' });
    expect(await db.select().from(webauthnChallenges).where(eq(webauthnChallenges.sessionId, session.id))).toEqual([]);
    expect(await secondFactorWithPasskey(deps(), rp, { ...session, secondFactorFailures: 1 }, theirs.get(options))).toEqual({ kind: 'wrong', reason: 'The passkey prompt expired. Try again.' });
  });

  it('asks for user verification without requiring it, and accepts a device that was only touched', async () => {
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const options = await registrationOptions(db, quiet(), rp, session, user, now);
    expect(options.authenticatorSelection).toEqual({ residentKey: 'preferred', userVerification: 'preferred', requireResidentKey: false });
    const touched = new SoftwareAuthenticator(ORIGIN, { userVerified: false, transports: [] });
    expect(await finishRegistration(db, quiet(), rp, session, user, touched.create(options), 'Key', now)).toMatchObject({ ok: true, passkey: { transports: [] } });
    const signingIn = await waiting(user.id);
    const request = await authenticationOptions(db, quiet(), rp, signingIn, now);
    expect(request.userVerification).toBe('preferred');
    expect((await secondFactorWithPasskey(deps(now), rp, signingIn, touched.get(request))).kind).toBe('signed_in');
  });

  it('asks for a new passkey with ES256 or RS256 only, which passkey apps on phones can sign in with', async () => {
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const { pubKeyCredParams } = await registrationOptions(db, quiet(), rp, session, user, now);
    expect(pubKeyCredParams).toEqual([{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }]);
  });

  it('refuses to save a passkey made with any algorithm it did not ask for', async () => {
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const notAskedFor = fc.oneof(fc.constantFrom(-8, -35, -36, -37, -48, -49, -50, -258, -65535), fc.integer({ min: -70000, max: 70000 })).filter(algorithm => algorithm !== -7 && algorithm !== -257);
    await fc.assert(
      fc.asyncProperty(notAskedFor, async algorithm => {
        const logs = captureLogs();
        const response = new SoftwareAuthenticator(ORIGIN, { algorithm }).create(await registrationOptions(db, quiet(), rp, session, user, now));
        expect(await finishRegistration(db, logs.logger, rp, session, user, response, 'Phone', now)).toEqual({ ok: false, reason: 'That passkey could not be checked. Try again.' });
        expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Passkey registration was refused', userId: user.id }]);
      }),
      { numRuns: 50 }
    );
    expect(await passkeysOf(db, user.id)).toEqual([]);
  });

  it('saves an RS256 passkey and signs in with it', async () => {
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const authenticator = new SoftwareAuthenticator(ORIGIN, { algorithm: -257 });
    expect(await finishRegistration(db, quiet(), rp, session, user, authenticator.create(await registrationOptions(db, quiet(), rp, session, user, now)), 'Laptop', now)).toMatchObject({ ok: true, passkey: { id: authenticator.credentialId } });
    const signingIn = await waiting(user.id);
    expect((await secondFactorWithPasskey(deps(now), rp, signingIn, authenticator.get(await authenticationOptions(db, quiet(), rp, signingIn, now)))).kind).toBe('signed_in');
  });

  it('treats a check that comes back unverified like a refused one', async () => {
    const logs = captureLogs();
    expect(await checked(logs.logger, { userId: 'u1' }, 'Passkey sign-in', () => Promise.resolve({ verified: false }))).toBeUndefined();
    expect(await checked(logs.logger, { userId: 'u1' }, 'Passkey sign-in', () => Promise.resolve({ verified: true, extra: 1 }))).toEqual({ verified: true, extra: 1 });
    expect(logs.lines()).toMatchObject([{ level: 40, userId: 'u1', msg: 'Passkey sign-in did not verify' }]);
  });

  it('logs each passkey step with the user and passkey', async () => {
    const logs = captureLogs();
    const user = await newUser();
    const now = new Date();
    const session = (await createSession(db, quiet(), user.id, 'signed_in', now)).session;
    const authenticator = new SoftwareAuthenticator(ORIGIN);
    const added = await finishRegistration(db, logs.logger, rp, session, user, authenticator.create(await registrationOptions(db, logs.logger, rp, session, user, now)), 'Key', now);
    if (!added.ok) throw new Error(added.reason);
    const signingIn = await waiting(user.id);
    const options = await authenticationOptions(db, logs.logger, rp, signingIn, now);
    const signature = authenticator.get(options);
    expect((await secondFactorWithPasskey({ ...deps(now), logger: logs.logger }, rp, signingIn, signature)).kind).toBe('signed_in');
    const replay = await waiting(user.id);
    await authenticationOptions(db, quiet(), rp, replay, now);
    await secondFactorWithPasskey({ ...deps(now), logger: logs.logger }, rp, replay, signature);
    const stranger = await waiting((await newUser()).id);
    await authenticationOptions(db, logs.logger, rp, stranger, now);
    await secondFactorWithPasskey({ ...deps(now), logger: logs.logger }, rp, stranger, authenticator.get(options));
    await removePasskey(db, logs.logger, stranger.userId, added.passkey.id);
    await removePasskey(db, logs.logger, user.id, added.passkey.id);
    const passkeyLines = logs.lines().filter(line => String(line.msg).startsWith('Passkey'));
    expect(passkeyLines.map(({ level, msg, userId, passkeyId, existing, passkeys: count, removed }) => ({ level, msg, userId, passkeyId, existing, count, removed }))).toEqual([
      { level: 20, msg: 'Passkey registration started', userId: user.id, existing: 0 },
      { level: 30, msg: 'Passkey added', userId: user.id, passkeyId: added.passkey.id },
      { level: 20, msg: 'Passkey sign-in started', userId: user.id, count: 1 },
      { level: 20, msg: 'Passkey sign-in verified', userId: user.id, passkeyId: added.passkey.id },
      { level: 40, msg: 'Passkey sign-in was refused', userId: user.id, passkeyId: added.passkey.id },
      { level: 20, msg: 'Passkey sign-in started', userId: stranger.userId, count: 0 },
      { level: 40, msg: 'Passkey sign-in used a passkey this user does not have', userId: stranger.userId },
      { level: 30, msg: 'Passkey removed', userId: stranger.userId, passkeyId: added.passkey.id, removed: false },
      { level: 30, msg: 'Passkey removed', userId: user.id, passkeyId: added.passkey.id, removed: true }
    ]);
  });

  it('removes only the owner’s passkey', async () => {
    const { user, authenticator } = await withPasskey();
    const other = await newUser();
    expect(await removePasskey(db, quiet(), other.id, authenticator.credentialId)).toBe(false);
    expect(await removePasskey(db, quiet(), user.id, authenticator.credentialId)).toBe(true);
    expect(await db.select().from(passkeys).where(eq(passkeys.userId, user.id))).toEqual([]);
  });
});

describe('readSession', () => {
  it('ignores an unknown token, deletes an expired session, and renews one with less than 15 days left', async () => {
    const user = await newUser();
    const start = new Date('2026-01-01T00:00:00Z');
    const issued = await createSession(db, quiet(), user.id, 'signed_in', start);
    expect(issued.session.expiresAt).toEqual(new Date('2026-01-31T00:00:00Z'));
    expect(await readSession(db, quiet(), 'not a token', start)).toBeUndefined();
    expect(await readSession(db, quiet(), issued.token, new Date('2026-01-16T00:00:00Z'))).toMatchObject({ renewed: false });
    expect(await readSession(db, quiet(), issued.token, new Date('2026-01-16T00:00:01Z'))).toMatchObject({ renewed: true, session: { expiresAt: new Date('2026-02-15T00:00:01Z') } });
    expect(await readSession(db, quiet(), issued.token, new Date('2026-02-15T00:00:01Z'))).toBeUndefined();
    expect(await db.select().from(sessions).where(eq(sessions.id, issued.session.id))).toEqual([]);
  });

  it('gives a waiting session 10 minutes and never renews it', async () => {
    const user = await newUser();
    const start = new Date('2026-03-01T00:00:00Z');
    const issued = await createSession(db, quiet(), user.id, 'second_factor', start);
    expect(issued.session.expiresAt).toEqual(new Date('2026-03-01T00:10:00Z'));
    expect(await readSession(db, quiet(), issued.token, new Date('2026-03-01T00:09:59Z'))).toMatchObject({ renewed: false, session: { stage: 'second_factor' } });
    expect(await readSession(db, quiet(), issued.token, new Date('2026-03-01T00:10:00Z'))).toBeUndefined();
  });
});

describe('what the session steps log', () => {
  it('logs creating, reading, renewing and ending sessions with the user, never the token', async () => {
    const logs = captureLogs();
    const user = await newUser();
    const start = new Date('2026-05-01T00:00:00Z');
    const issued = await createSession(db, logs.logger, user.id, 'signed_in', start);
    await readSession(db, logs.logger, 'not a token', start);
    await readSession(db, logs.logger, issued.token, new Date('2026-05-20T00:00:00Z'));
    const other = await createSession(db, logs.logger, user.id, 'signed_in', start);
    await endSession(db, logs.logger, other.session);
    await endAllSessions(db, logs.logger, user.id);
    const expired = await createSession(db, logs.logger, user.id, 'second_factor', start);
    await readSession(db, logs.logger, expired.token, new Date('2026-05-01T01:00:00Z'));
    expect(logs.lines().map(({ level, msg, userId, stage, expiresAt, ended }) => ({ level, msg, userId, stage, expiresAt, ended }))).toEqual([
      { level: 20, msg: 'Session created', userId: user.id, stage: 'signed_in', expiresAt: '2026-05-31T00:00:00.000Z' },
      { level: 20, msg: 'Session cookie matches no session' },
      { level: 20, msg: 'Session renewed', userId: user.id, expiresAt: '2026-06-19T00:00:00.000Z' },
      { level: 20, msg: 'Session created', userId: user.id, stage: 'signed_in', expiresAt: '2026-05-31T00:00:00.000Z' },
      { level: 20, msg: 'Session ended', userId: user.id },
      { level: 20, msg: 'Email links revoked', userId: user.id },
      { level: 30, msg: 'Sessions ended', userId: user.id, ended: 1 },
      { level: 20, msg: 'Session created', userId: user.id, stage: 'second_factor', expiresAt: '2026-05-01T00:10:00.000Z' },
      { level: 20, msg: 'Expired session deleted', userId: user.id, stage: 'second_factor' }
    ]);
    expect(logs.lines().find(line => line.msg === 'Sessions ended')).toMatchObject({ emailChangesCancelled: 0 });
    expect(logs.raw()).not.toContain(issued.token);
  });

  it('logs used-up attempts and answers for a sign-in step that is already over', async () => {
    const user = await newUser();
    const logs = captureLogs();
    const session = await waiting(user.id);
    for (let attempt = 0; attempt < SECOND_FACTOR_ATTEMPTS; attempt += 1) await failSecondFactor(db, logs.logger, session);
    expect(await failSecondFactor(db, logs.logger, session)).toBe(true);
    expect(await completeSecondFactor(db, logs.logger, session, new Date())).toBeUndefined();
    expect(logs.lines().map(({ level, msg, userId, failures }) => ({ level, msg, userId, failures }))).toEqual([
      { level: 40, msg: 'Second-factor attempts used up; session ended', userId: user.id, failures: SECOND_FACTOR_ATTEMPTS },
      { level: 40, msg: 'Wrong second factor for a waiting session that was already finished or ended', userId: user.id },
      { level: 40, msg: 'Second factor accepted, but its waiting session was already finished or ended', userId: user.id }
    ]);
  });

  it('logs authenticator-app checks and removal', async () => {
    const logs = captureLogs();
    const now = new Date();
    const { user, key } = await withTotp(now);
    const fresh = await newUser();
    await checkTotp(db, logs.logger, KEY, fresh.id, '000000', now, true);
    await checkTotp(db, logs.logger, KEY, user.id, hotp(key, totpStep(now) - 1), now, true);
    await checkTotp(db, logs.logger, KEY, user.id, hotp(key, totpStep(now)), now, true);
    await startTotpSetup(db, logs.logger, KEY, user.id);
    await removeTotp(db, logs.logger, fresh.id);
    await removeTotp(db, logs.logger, user.id);
    await startTotpSetup(db, logs.logger, KEY, user.id);
    expect(logs.lines().map(({ level, msg, userId, confirmed, accepted, removed }) => ({ level, msg, userId, confirmed, accepted, removed }))).toEqual([
      { level: 20, msg: 'No authenticator app to check a code against', userId: fresh.id, confirmed: true },
      { level: 20, msg: 'Authenticator code refused', userId: user.id, confirmed: true },
      { level: 20, msg: 'Authenticator code checked', userId: user.id, confirmed: true, accepted: true },
      { level: 30, msg: 'Authenticator app setup refused; one is already turned on', userId: user.id },
      { level: 30, msg: 'Authenticator app removed', userId: fresh.id, removed: false },
      { level: 30, msg: 'Authenticator app removed', userId: user.id, removed: true },
      { level: 20, msg: 'Authenticator app setup started', userId: user.id }
    ]);
  });

  it('logs recovery codes being made and checked, never the codes', async () => {
    const logs = captureLogs();
    const user = await newUser();
    const [code = ''] = await replaceRecoveryCodes(db, logs.logger, user.id);
    await useRecoveryCode(db, logs.logger, user.id, code, new Date());
    await useRecoveryCode(db, logs.logger, user.id, code, new Date());
    expect(await removeRecoveryCodes(db, logs.logger, user.id)).toBe(RECOVERY_CODE_COUNT);
    expect(await recoveryCodesLeft(db, user.id)).toBe(0);
    expect(logs.lines().map(({ level, msg, userId, count, accepted }) => ({ level, msg, userId, count, accepted }))).toEqual([
      { level: 30, msg: 'Recovery codes replaced', userId: user.id, count: RECOVERY_CODE_COUNT },
      { level: 20, msg: 'Recovery code checked', userId: user.id, accepted: true },
      { level: 20, msg: 'Recovery code checked', userId: user.id, accepted: false },
      { level: 30, msg: 'Recovery codes removed', userId: user.id, count: RECOVERY_CODE_COUNT }
    ]);
    expect(logs.raw()).not.toContain(code);
    expect(normalizeRecoveryCode(' ABCDE-fghjk ')).toBe('abcdefghjk');
  });
});

describe('the second-factor audit trail', () => {
  it('records each answer with its method, reason and whether the step restarts', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    const [code = ''] = await replaceRecoveryCodes(db, quiet(), user.id);
    const first = await waiting(user.id, now);
    await secondFactorWithTotp(deps(now), KEY, first, '000000');
    await secondFactorWithTotp(deps(now), KEY, first, hotp(key, totpStep(now)));
    await secondFactorWithRecoveryCode(deps(now), await waiting(user.id, now), code);
    const events = await db.select().from(securityEvents).where(eq(securityEvents.userId, user.id)).orderBy(securityEvents.id);
    expect(events.map(({ event, succeeded, details }) => ({ event, succeeded, details }))).toEqual([
      { event: 'second_factor_totp', succeeded: false, details: { reason: 'That code is wrong or was already used.', restart: false } },
      { event: 'second_factor_totp', succeeded: true, details: {} },
      { event: 'second_factor_recovery_code', succeeded: true, details: {} }
    ]);
  });

  it('records a passkey answer under its own name', async () => {
    const { user, authenticator } = await withPasskey();
    const session = await waiting(user.id);
    await secondFactorWithPasskey(deps(), rp, session, authenticator.get(await authenticationOptions(db, quiet(), rp, session, new Date())));
    expect(await db.select({ event: securityEvents.event, succeeded: securityEvents.succeeded }).from(securityEvents).where(eq(securityEvents.userId, user.id))).toEqual([{ event: 'second_factor_passkey', succeeded: true }]);
  });

  it('records a right answer that came too late as a failure', async () => {
    const user = await newUser();
    const [first = '', second = ''] = await replaceRecoveryCodes(db, quiet(), user.id);
    const session = await waiting(user.id);
    await secondFactorWithRecoveryCode(deps(), session, first);
    await secondFactorWithRecoveryCode(deps(), session, second);
    const events = await db.select().from(securityEvents).where(eq(securityEvents.userId, user.id)).orderBy(securityEvents.id);
    expect(events.map(({ event, succeeded, details }) => ({ event, succeeded, details }))).toEqual([
      { event: 'second_factor_recovery_code', succeeded: true, details: {} },
      { event: 'second_factor_recovery_code', succeeded: false, details: { reason: 'the sign-in step was already finished or ended' } }
    ]);
  });
});
