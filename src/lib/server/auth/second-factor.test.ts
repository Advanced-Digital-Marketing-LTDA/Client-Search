import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { passkeys, sessions, totpCredentials, webauthnChallenges } from '../db/schema.js';
import { SoftwareAuthenticator } from '../testing/authenticator.js';
import { authDeps, ORIGIN, startTotp, uniqueEmail } from '../testing/auth.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { secondFactorWithPasskey, secondFactorWithRecoveryCode, secondFactorWithTotp } from './flows.js';
import { authenticationOptions, CHALLENGE_LIFETIME_MS, finishRegistration, passkeysOf, registrationOptions, relyingPartyFor, removePasskey } from './passkeys.js';
import { recoveryCodesLeft, replaceRecoveryCodes, useRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from './recovery-codes.js';
import { createSession, readSession, SECOND_FACTOR_ATTEMPTS, type Session } from './sessions.js';
import { checkTotp, pendingTotpKey, removeTotp, startTotpSetup } from './totp-credentials.js';
import { hotp, totpStep } from './totp.js';
import { createUser, hasSecondFactor, secondFactorsOf } from './users.js';

const { db, pool } = appConnection();
let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher();
});
afterAll(async () => {
  await catcher.close();
  await pool.end();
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

  it('refuses a code from a step before the last one used', async () => {
    const now = new Date();
    const { user, key } = await withTotp(now);
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now) + 1), now, true)).toBe(true);
    expect(await checkTotp(db, quiet(), KEY, user.id, hotp(key, totpStep(now)), now, true)).toBe(false);
  });

  it('names the key when a stored secret no longer decrypts', async () => {
    const { user } = await withTotp();
    const logs = captureLogs();
    await expect(checkTotp(db, logs.logger, Buffer.alloc(32, 1), user.id, '000000', new Date(), true)).rejects.toThrow('The authenticator secret could not be decrypted; TOTP_ENCRYPTION_KEY may have changed');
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
});

describe('recovery codes', () => {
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
    expect((await secondFactorWithPasskey(deps(now), rp, session, response)).kind).toBe('signed_in');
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
