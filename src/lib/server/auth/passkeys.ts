import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON
} from '@simplewebauthn/server';
import { COSEALG } from '@simplewebauthn/server/helpers';
import { and, eq, gt } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { single } from '../db/rows.js';
import { passkeys, webauthnChallenges } from '../db/schema.js';
import type { Session } from './sessions.js';
import type { User } from './users.js';

const RP_NAME = 'ClientSearch';
/** How long the browser has to answer a passkey prompt. */
export const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;
/**
 * New passkeys use ES256 or RS256. SimpleWebAuthn's own list starts with ML-DSA-44 on Node 24, and passkey apps on
 * phones, such as Proton Pass on Android, save an ML-DSA-44 passkey that they then cannot sign in with.
 */
const PASSKEY_ALGORITHMS = [COSEALG.ES256, COSEALG.RS256];

export type Passkey = typeof passkeys.$inferSelect;
type ChallengePurpose = (typeof webauthnChallenges.$inferSelect)['purpose'];

/** The site a passkey belongs to: the app's origin and its host name. */
export interface RelyingParty {
  origin: string;
  id: string;
}

export function relyingPartyFor(origin: string): RelyingParty {
  return { origin, id: new URL(origin).hostname };
}

async function storeChallenge(db: Database, session: Session, purpose: ChallengePurpose, challenge: string, now: Date): Promise<void> {
  const expiresAt = new Date(now.getTime() + CHALLENGE_LIFETIME_MS);
  await db.insert(webauthnChallenges).values({ sessionId: session.id, purpose, challenge, expiresAt }).onConflictDoUpdate({ target: webauthnChallenges.sessionId, set: { purpose, challenge, expiresAt } });
}

/** Takes the session's open challenge for this purpose, once; an expired or answered one is gone. */
async function takeChallenge(db: Database, session: Session, purpose: ChallengePurpose, now: Date): Promise<string | undefined> {
  const [row] = await db
    .delete(webauthnChallenges)
    .where(and(eq(webauthnChallenges.sessionId, session.id), eq(webauthnChallenges.purpose, purpose), gt(webauthnChallenges.expiresAt, now)))
    .returning({ challenge: webauthnChallenges.challenge });
  return row?.challenge;
}

export function passkeysOf(db: Database, userId: string): Promise<Passkey[]> {
  return db.query.passkeys.findMany({ where: eq(passkeys.userId, userId), orderBy: passkeys.createdAt });
}

/** Options for the browser to create a passkey for this user, excluding ones they already have. */
export async function registrationOptions(db: Database, logger: Logger, rp: RelyingParty, session: Session, user: User, now: Date): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const existing = await passkeysOf(db, user.id);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.id,
    userName: user.email,
    userID: Buffer.from(user.id),
    attestationType: 'none',
    excludeCredentials: existing.map(key => ({ id: key.id, transports: key.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS
  });
  await storeChallenge(db, session, 'register', options.challenge, now);
  logger.debug({ userId: user.id, existing: existing.length }, 'Passkey registration started');
  return options;
}

export type PasskeyOutcome = { ok: true; passkey: Passkey } | { ok: false; reason: string };

const UNCHECKED: PasskeyOutcome = { ok: false, reason: 'That passkey could not be checked. Try again.' };
const EXPIRED: PasskeyOutcome = { ok: false, reason: 'The passkey prompt expired. Try again.' };

/** Runs a WebAuthn check. A response that fails it, by throwing or by not verifying, is logged and returned as undefined. */
export async function checked<T extends { verified: boolean }>(logger: Logger, fields: Record<string, unknown>, action: string, run: () => Promise<T>): Promise<(T & { verified: true }) | undefined> {
  let result: T;
  try {
    result = await run();
  } catch (err) {
    logger.warn({ err, ...fields }, `${action} was refused`);
    return undefined;
  }
  if (result.verified) return result as T & { verified: true };
  logger.warn(fields, `${action} did not verify`);
  return undefined;
}

/** Checks the browser's new passkey against the stored challenge and saves it. */
export async function finishRegistration(db: Database, logger: Logger, rp: RelyingParty, session: Session, user: User, response: RegistrationResponseJSON, name: string, now: Date): Promise<PasskeyOutcome> {
  const challenge = await takeChallenge(db, session, 'register', now);
  if (challenge === undefined) return EXPIRED;
  const verification = await checked(logger, { userId: user.id }, 'Passkey registration', () =>
    verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: false, supportedAlgorithmIDs: PASSKEY_ALGORITHMS })
  );
  if (!verification) return UNCHECKED;
  const { credential } = verification.registrationInfo;
  const passkey = single(
    await db
      .insert(passkeys)
      .values({ id: credential.id, userId: user.id, name, publicKey: Buffer.from(credential.publicKey), counter: credential.counter, transports: credential.transports ?? [] })
      .returning());
  logger.info({ userId: user.id, passkeyId: passkey.id }, 'Passkey added');
  return { ok: true, passkey };
}

/** Options for the browser to sign with one of this user's passkeys. */
export async function authenticationOptions(db: Database, logger: Logger, rp: RelyingParty, session: Session, now: Date): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const keys = await passkeysOf(db, session.userId);
  const options = await generateAuthenticationOptions({ rpID: rp.id, allowCredentials: keys.map(key => ({ id: key.id, transports: key.transports })), userVerification: 'preferred' });
  await storeChallenge(db, session, 'authenticate', options.challenge, now);
  logger.debug({ userId: session.userId, passkeys: keys.length }, 'Passkey sign-in started');
  return options;
}

/** Checks a passkey signature against the stored challenge and the user's own passkey, and records its new counter. */
export async function finishAuthentication(db: Database, logger: Logger, rp: RelyingParty, session: Session, response: AuthenticationResponseJSON, now: Date): Promise<PasskeyOutcome> {
  const challenge = await takeChallenge(db, session, 'authenticate', now);
  if (challenge === undefined) return EXPIRED;
  const passkey = await db.query.passkeys.findFirst({ where: and(eq(passkeys.id, response.id), eq(passkeys.userId, session.userId)) });
  if (!passkey) {
    logger.warn({ userId: session.userId }, 'Passkey sign-in used a passkey this user does not have');
    return { ok: false, reason: 'That passkey is not set up for this account.' };
  }
  const credential = { id: passkey.id, publicKey: new Uint8Array(passkey.publicKey), counter: passkey.counter, transports: passkey.transports };
  const verification = await checked(logger, { userId: session.userId, passkeyId: passkey.id }, 'Passkey sign-in', () =>
    verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, credential, requireUserVerification: false })
  );
  if (!verification) return UNCHECKED;
  const updated = single(await db.update(passkeys).set({ counter: verification.authenticationInfo.newCounter, lastUsedAt: now }).where(eq(passkeys.id, passkey.id)).returning());
  logger.debug({ userId: session.userId, passkeyId: passkey.id }, 'Passkey sign-in verified');
  return { ok: true, passkey: updated };
}

export async function removePasskey(db: Database, logger: Logger, userId: string, passkeyId: string): Promise<boolean> {
  const removed = await db.delete(passkeys).where(and(eq(passkeys.id, passkeyId), eq(passkeys.userId, userId))).returning({ id: passkeys.id });
  logger.info({ userId, passkeyId, removed: removed.length > 0 }, 'Passkey removed');
  return removed.length > 0;
}
