import { and, eq, ne, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { sessions, users } from '../db/schema.js';
import { revokeEmailTokens } from './email-tokens.js';
import { hashToken, newToken } from './tokens.js';
import { lockUser, type User } from './users.js';

export const SESSION_COOKIE = 'session';

const DAY = 24 * 60 * 60 * 1000;
/** A signed-in session lasts 30 days from its last renewal. */
export const SESSION_LIFETIME_MS = 30 * DAY;
/** A session used with less than 15 days left is extended back to 30. */
export const SESSION_RENEW_BELOW_MS = 15 * DAY;
/** The time allowed between the password or link and the second factor. */
export const SECOND_FACTOR_LIFETIME_MS = 10 * 60 * 1000;
/** Wrong codes or passkeys allowed in one second-factor step before it must start again. */
export const SECOND_FACTOR_ATTEMPTS = 5;

export type Session = typeof sessions.$inferSelect;
export type SessionStage = Session['stage'];

export interface IssuedSession {
  token: string;
  session: Session;
}

function lifetimeOf(stage: SessionStage): number {
  return stage === 'signed_in' ? SESSION_LIFETIME_MS : SECOND_FACTOR_LIFETIME_MS;
}

/** Starts a session and returns the token for the cookie; only its hash is stored. */
export async function createSession(db: Queryable, logger: Logger, userId: string, stage: SessionStage, now: Date): Promise<IssuedSession> {
  const token = newToken();
  const session = single(await db.insert(sessions).values({ id: hashToken(token), userId, stage, createdAt: now, expiresAt: new Date(now.getTime() + lifetimeOf(stage)) }).returning());
  logger.debug({ userId, stage, expiresAt: session.expiresAt }, 'Session created');
  return { token, session };
}

export interface ValidSession {
  session: Session;
  user: User;
  /** Set when the session was extended, so the cookie's expiry must be sent again. */
  renewed: boolean;
}

/** The live session for a cookie token, extended if it is signed in and past half its life. An expired one is deleted. */
export async function readSession(db: Database, logger: Logger, token: string, now: Date): Promise<ValidSession | undefined> {
  const id = hashToken(token);
  const [row] = await db.select({ session: sessions, user: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.id, id));
  if (!row) {
    logger.debug('Session cookie matches no session');
    return undefined;
  }
  if (row.session.expiresAt <= now) {
    await db.delete(sessions).where(eq(sessions.id, id));
    logger.debug({ userId: row.user.id, stage: row.session.stage }, 'Expired session deleted');
    return undefined;
  }
  if (row.session.stage === 'signed_in' && row.session.expiresAt.getTime() - now.getTime() < SESSION_RENEW_BELOW_MS) {
    const session = single(await db.update(sessions).set({ expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS) }).where(eq(sessions.id, id)).returning());
    logger.debug({ userId: row.user.id, expiresAt: session.expiresAt }, 'Session renewed');
    return { session, user: row.user, renewed: true };
  }
  return { ...row, renewed: false };
}

/**
 * Finishes the second-factor step: the waiting session is deleted and a new signed-in one issued, so a token seen before
 * the second factor is worth nothing after it. Returns undefined when the waiting session is already gone, because
 * another request finished or ended it first.
 */
export async function completeSecondFactor(db: Database, logger: Logger, waiting: Session, now: Date): Promise<IssuedSession | undefined> {
  return db.transaction(async tx => {
    // Takes the account first, as signing out everywhere does, so the two never hold each other's rows.
    await lockUser(tx, waiting.userId);
    const deleted = await tx.delete(sessions).where(and(eq(sessions.id, waiting.id), eq(sessions.stage, 'second_factor'))).returning({ id: sessions.id });
    if (deleted.length === 0) {
      logger.warn({ userId: waiting.userId }, 'Second factor accepted, but its waiting session was already finished or ended');
      return undefined;
    }
    return createSession(tx, logger, waiting.userId, 'signed_in', now);
  });
}

/**
 * Counts a wrong second factor in the database, so answers sent at the same time are all counted. Returns true when
 * the attempts are used up, or the waiting session is already gone, in which case the person must sign in again.
 */
export async function failSecondFactor(db: Database, logger: Logger, waiting: Session): Promise<boolean> {
  const [updated] = await db
    .update(sessions)
    .set({ secondFactorFailures: sql`${sessions.secondFactorFailures} + 1` })
    .where(eq(sessions.id, waiting.id))
    .returning({ failures: sessions.secondFactorFailures });
  if (!updated) {
    logger.warn({ userId: waiting.userId }, 'Wrong second factor for a waiting session that was already finished or ended');
    return true;
  }
  if (updated.failures < SECOND_FACTOR_ATTEMPTS) return false;
  await db.delete(sessions).where(eq(sessions.id, waiting.id));
  logger.warn({ userId: waiting.userId, failures: updated.failures }, 'Second-factor attempts used up; session ended');
  return true;
}

export async function endSession(db: Database, logger: Logger, session: Session): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, session.id));
  logger.debug({ userId: session.userId }, 'Session ended');
}

/**
 * Ends every session of a user, optionally keeping one, after a password reset or on request. It also cancels the
 * user's pending email-change links, which go to an address of the requester's choosing and would outlive the sign-out.
 */
export function endAllSessions(db: Queryable, logger: Logger, userId: string, keep?: Session): Promise<number> {
  return db.transaction(async tx => {
    // Waits for an email change being requested for the account, so its link is issued before this cancels it, or not at all.
    await lockUser(tx, userId);
    const ended = await tx
      .delete(sessions)
      .where(keep ? and(eq(sessions.userId, userId), ne(sessions.id, keep.id)) : eq(sessions.userId, userId))
      .returning({ id: sessions.id });
    const revoked = await revokeEmailTokens(tx, logger, userId, 'change_email');
    logger.info({ userId, ended: ended.length, emailChangesCancelled: revoked }, 'Sessions ended');
    return ended.length;
  });
}
