import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { users } from '../db/schema.js';
import type { Mailer } from '../mail/mailer.js';
import { accountExistsMessage, linkTo, resetPasswordMessage, signInLinkMessage, verifyEmailMessage } from '../mail/messages.js';
import { recordEvent, type RequestContext, type SecurityEventName } from './audit.js';
import { consumeEmailToken, findEmailToken, issueEmailToken } from './email-tokens.js';
import { finishAuthentication, type RelyingParty } from './passkeys.js';
import { hashPassword, verifyPassword } from './password.js';
import { useRecoveryCode } from './recovery-codes.js';
import { completeSecondFactor, createSession, endAllSessions, failSecondFactor, type IssuedSession, type Session } from './sessions.js';
import { passwordSignInPaused, WRONG_PASSWORD } from './throttle.js';
import { checkTotp } from './totp-credentials.js';
import { createUser, findUserByEmail, hasSecondFactor, type User } from './users.js';

/** What every sign-in step needs: the database, a request logger, the mailer, the app's origin, the caller and the time. */
export interface AuthDeps {
  db: Database;
  logger: Logger;
  mailer: Mailer;
  origin: string;
  context: RequestContext;
  now: Date;
}

export const PATHS = { signIn: '/signin', signInLink: '/signin/link', verifyEmail: '/verify-email', resetPassword: '/reset-password/new' } as const;

/** Verified against when an email has no password, so a wrong email takes as long as a wrong password. */
let decoyHash: Promise<string> | undefined;
function decoy(): Promise<string> {
  // Stryker disable next-line StringLiteral: any decoy text works, since no stored hash is checked against it.
  decoyHash ??= hashPassword('a decoy password that matches nothing');
  return decoyHash;
}

function audit(deps: AuthDeps, event: SecurityEventName, succeeded: boolean, fields: { userId?: string; email?: string; details?: Record<string, unknown> } = {}) {
  return recordEvent(deps.db, deps.logger, deps.context, { event, succeeded, at: deps.now, ...fields });
}

/** Opens a session after the first factor: waiting for a second one if the user has any, otherwise signed in. */
async function startSession(deps: Pick<AuthDeps, 'logger' | 'now'> & { db: Queryable }, user: User): Promise<IssuedSession> {
  const stage = (await hasSecondFactor(deps.db, user.id)) ? 'second_factor' : 'signed_in';
  return createSession(deps.db, deps.logger, user.id, stage, deps.now);
}

/** Emails a new link to confirm the user's email. */
export async function sendConfirmation(deps: AuthDeps, user: User): Promise<void> {
  const token = await issueEmailToken(deps.db, deps.logger, { purpose: 'verify_email', email: user.email, userId: user.id }, deps.now);
  await deps.mailer.send(verifyEmailMessage(user.email, linkTo(deps.origin, PATHS.verifyEmail, token)), 'verify_email');
}

/**
 * Creates an account with a password and emails a confirmation link. For an email that already has an account it
 * emails a note instead, so the form's answer is the same either way and reveals nothing.
 */
export async function signUpWithPassword(deps: AuthDeps, email: string, password: string): Promise<void> {
  const existing = await findUserByEmail(deps.db, email);
  if (existing) {
    await deps.mailer.send(accountExistsMessage(email, new URL(PATHS.signIn, deps.origin).href), 'account_exists');
    await audit(deps, 'sign_up', false, { userId: existing.id, email, details: { reason: 'email already has an account' } });
    return;
  }
  const user = await createUser(deps.db, deps.logger, { email, passwordHash: await hashPassword(password), verified: false }, deps.now);
  await sendConfirmation(deps, user);
  await audit(deps, 'sign_up', true, { userId: user.id, email });
}

export type EmailConfirmation = 'confirmed' | 'invalid' | 'wrong_password';

/**
 * Confirms an email from its sign-up link, but only with the password chosen at sign-up. Anyone can sign up with someone
 * else's address, so without this the address owner could confirm an account whose password the person who signed up
 * knows. A wrong password leaves the link usable; the owner can still sign in by email link, which drops that password.
 */
export async function verifyEmail(deps: AuthDeps, token: string, password: string): Promise<EmailConfirmation> {
  const link = await findEmailToken(deps.db, deps.logger, token, 'verify_email', deps.now);
  if (!link?.userId) return invalidConfirmation(deps);
  const userId = link.userId;
  const user = single(await deps.db.select().from(users).where(eq(users.id, userId)));
  if (!(await verifyPassword(user.passwordHash ?? (await decoy()), password))) {
    await audit(deps, 'email_verified', false, { userId, email: link.email, details: { reason: 'wrong password' } });
    return 'wrong_password';
  }
  const confirmed = await deps.db.transaction(async tx => {
    if (!(await consumeEmailToken(tx, deps.logger, token, 'verify_email', deps.now))) return false;
    single(await tx.update(users).set({ emailVerifiedAt: deps.now, updatedAt: deps.now }).where(eq(users.id, userId)).returning({ id: users.id }));
    return true;
  });
  if (!confirmed) return invalidConfirmation(deps);
  await audit(deps, 'email_verified', true, { userId, email: link.email });
  return 'confirmed';
}

async function invalidConfirmation(deps: AuthDeps): Promise<'invalid'> {
  await audit(deps, 'email_verified', false, { details: { reason: 'link invalid, used or expired' } });
  return 'invalid';
}

export type PasswordSignIn = { kind: 'signed_in'; issued: IssuedSession } | { kind: 'wrong' } | { kind: 'paused' } | { kind: 'unconfirmed'; user: User };

/**
 * Signs in with an email and password. A wrong email and a wrong password get the same answer. An unconfirmed email is
 * refused with its user, for the caller to send a new confirmation link once its email limits allow. After ten wrong passwords in 15 minutes the email can only sign in by link until the window passes.
 */
export async function signInWithPassword(deps: AuthDeps, email: string, password: string): Promise<PasswordSignIn> {
  if (await passwordSignInPaused(deps.db, deps.logger, email, deps.now)) {
    await audit(deps, 'sign_in_password', false, { email, details: { reason: 'paused after too many failures' } });
    return { kind: 'paused' };
  }
  const user = await findUserByEmail(deps.db, email);
  const matches = await verifyPassword(user?.passwordHash ?? (await decoy()), password);
  // Stryker disable next-line ConditionalExpression: a missing user or password was checked against the decoy, which never matches, so these two only narrow the type.
  if (!user || !user.passwordHash || !matches) {
    await audit(deps, 'sign_in_password', false, { userId: user?.id, email, details: { reason: WRONG_PASSWORD } });
    return { kind: 'wrong' };
  }
  if (!user.emailVerifiedAt) {
    await audit(deps, 'sign_in_password', false, { userId: user.id, email, details: { reason: 'email not confirmed' } });
    return { kind: 'unconfirmed', user };
  }
  const issued = await startSession(deps, user);
  await audit(deps, 'sign_in_password', true, { userId: user.id, email, details: { stage: issued.session.stage } });
  return { kind: 'signed_in', issued };
}

/** Emails a sign-in link, which also creates the account if the email has none. */
export async function requestSignInLink(deps: AuthDeps, email: string): Promise<void> {
  const user = await findUserByEmail(deps.db, email);
  const token = await issueEmailToken(deps.db, deps.logger, { purpose: 'sign_in', email, userId: user?.id ?? null }, deps.now);
  await deps.mailer.send(signInLinkMessage(email, linkTo(deps.origin, PATHS.signInLink, token)), 'sign_in');
  await audit(deps, 'sign_in_link_sent', true, { userId: user?.id, email });
}

/** Signs in with an emailed link, creating the account on first use; the link proves the email, so it is marked confirmed. */
export async function signInWithLink(deps: AuthDeps, token: string): Promise<IssuedSession | undefined> {
  // One transaction, so a failure making the account or session leaves the link unused for another try.
  const signedIn = await deps.db.transaction(async tx => {
    const link = await consumeEmailToken(tx, deps.logger, token, 'sign_in', deps.now);
    if (!link) return undefined;
    let user = await findUserByEmail(tx, link.email);
    const details: Record<string, unknown> = {};
    if (!user) user = await createUser(tx, deps.logger, { email: link.email, passwordHash: null, verified: true }, deps.now);
    else if (!user.emailVerifiedAt) {
      // Anyone could have signed up with this email and a password of their choosing; the link proves only the inbox, so
      // that password goes. Its owner can set one again with a reset link.
      await tx.update(users).set({ emailVerifiedAt: deps.now, passwordHash: null, updatedAt: deps.now }).where(eq(users.id, user.id));
      if (user.passwordHash) {
        deps.logger.info({ userId: user.id }, 'Unconfirmed password removed at first link sign-in');
        details.unconfirmedPasswordRemoved = true;
      }
    }
    return { user, details, issued: await startSession({ ...deps, db: tx }, user) };
  });
  if (!signedIn) {
    await audit(deps, 'sign_in_link', false, { details: { reason: 'link invalid, used or expired' } });
    return undefined;
  }
  const { user, details, issued } = signedIn;
  await audit(deps, 'sign_in_link', true, { userId: user.id, email: user.email, details: { stage: issued.session.stage, ...details } });
  return issued;
}

/** Emails a reset link if the email has an account; the answer is the same either way. */
export async function requestPasswordReset(deps: AuthDeps, email: string): Promise<void> {
  const user = await findUserByEmail(deps.db, email);
  if (!user) {
    await audit(deps, 'password_reset_requested', false, { email, details: { reason: 'no account' } });
    return;
  }
  const token = await issueEmailToken(deps.db, deps.logger, { purpose: 'reset_password', email, userId: user.id }, deps.now);
  await deps.mailer.send(resetPasswordMessage(email, linkTo(deps.origin, PATHS.resetPassword, token)), 'reset_password');
  await audit(deps, 'password_reset_requested', true, { userId: user.id, email });
}

/** Sets a new password from a reset link, confirms the email, and signs out every session. */
export async function resetPassword(deps: AuthDeps, token: string, password: string): Promise<boolean> {
  const passwordHash = await hashPassword(password);
  // One transaction, so a failed update leaves the link unused for another try.
  const reset = await deps.db.transaction(async tx => {
    const link = await consumeEmailToken(tx, deps.logger, token, 'reset_password', deps.now);
    if (!link?.userId) return undefined;
    const userId = link.userId;
    // A link sent to an address the account no longer has is void, including one issued while the address was changing.
    const updated = await tx.update(users).set({ passwordHash, emailVerifiedAt: deps.now, updatedAt: deps.now }).where(and(eq(users.id, userId), eq(users.email, link.email))).returning({ id: users.id });
    if (updated.length === 0) {
      deps.logger.warn({ userId }, 'Password reset refused: the link was sent to an address the account no longer has');
      return undefined;
    }
    return { userId, email: link.email, ended: await endAllSessions(tx, deps.logger, userId) };
  });
  if (!reset) {
    await audit(deps, 'password_reset', false, { details: { reason: 'link invalid, used or expired' } });
    return false;
  }
  await audit(deps, 'password_reset', true, { userId: reset.userId, email: reset.email, details: { sessionsEnded: reset.ended } });
  return true;
}

export type SecondFactorResult = { kind: 'signed_in'; issued: IssuedSession } | { kind: 'wrong'; reason: string } | { kind: 'restart' };

/** Finishes a second-factor attempt: `refusal` is undefined when the answer was accepted, else the reason to show. */
async function settleSecondFactor(deps: AuthDeps, session: Session, event: SecurityEventName, refusal: string | undefined): Promise<SecondFactorResult> {
  if (refusal === undefined) {
    const issued = await completeSecondFactor(deps.db, deps.logger, session, deps.now);
    await audit(deps, event, issued !== undefined, { userId: session.userId, details: issued ? undefined : { reason: 'the sign-in step was already finished or ended' } });
    return issued ? { kind: 'signed_in', issued } : { kind: 'restart' };
  }
  const restart = await failSecondFactor(deps.db, deps.logger, session);
  await audit(deps, event, false, { userId: session.userId, details: { reason: refusal, restart } });
  return restart ? { kind: 'restart' } : { kind: 'wrong', reason: refusal };
}

export async function secondFactorWithTotp(deps: AuthDeps, encryptionKey: Buffer, session: Session, code: string): Promise<SecondFactorResult> {
  const accepted = await checkTotp(deps.db, deps.logger, encryptionKey, session.userId, code, deps.now, true);
  return settleSecondFactor(deps, session, 'second_factor_totp', accepted ? undefined : 'That code is wrong or was already used.');
}

export async function secondFactorWithRecoveryCode(deps: AuthDeps, session: Session, code: string): Promise<SecondFactorResult> {
  const accepted = await useRecoveryCode(deps.db, deps.logger, session.userId, code, deps.now);
  return settleSecondFactor(deps, session, 'second_factor_recovery_code', accepted ? undefined : 'That recovery code is wrong or was already used.');
}

export async function secondFactorWithPasskey(deps: AuthDeps, rp: RelyingParty, session: Session, response: AuthenticationResponseJSON): Promise<SecondFactorResult> {
  const outcome = await finishAuthentication(deps.db, deps.logger, rp, session, response, deps.now);
  return settleSecondFactor(deps, session, 'second_factor_passkey', outcome.ok ? undefined : outcome.reason);
}
