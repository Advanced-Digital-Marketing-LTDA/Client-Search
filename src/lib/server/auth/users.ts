import { and, count, eq, isNotNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { memberships, passkeys, totpCredentials, users, workspaces } from '../db/schema.js';

export type User = typeof users.$inferSelect;

/** An email as typed into a form: trimmed and lower-cased, which is how it is stored. */
export const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email address').max(254, 'Enter a valid email address'));

export function findUserByEmail(db: Queryable, email: string): Promise<User | undefined> {
  return db.query.users.findFirst({ where: eq(users.email, email) });
}

export interface NewUser {
  email: string;
  passwordHash: string | null;
  verified: boolean;
}

/** Creates a user with their own workspace, which they own. All three rows are written together or not at all. */
export async function createUser(db: Queryable, logger: Logger, { email, passwordHash, verified }: NewUser, now: Date): Promise<User> {
  const user = await db.transaction(async tx => {
    const created = single(await tx.insert(users).values({ email, passwordHash, emailVerifiedAt: verified ? now : null }).returning());
    const workspace = single(await tx.insert(workspaces).values({ name: 'My workspace' }).returning({ id: workspaces.id }));
    await tx.insert(memberships).values({ workspaceId: workspace.id, userId: created.id, role: 'owner' });
    return created;
  });
  logger.info({ userId: user.id, verified }, 'User and workspace created');
  return user;
}

/** The second factors a user has set up; an unconfirmed authenticator app does not count. */
export async function secondFactorsOf(db: Queryable, userId: string): Promise<{ totp: boolean; passkeys: number }> {
  const totp = single(await db.select({ n: count() }).from(totpCredentials).where(and(eq(totpCredentials.userId, userId), isNotNull(totpCredentials.confirmedAt))));
  const keys = single(await db.select({ n: count() }).from(passkeys).where(eq(passkeys.userId, userId)));
  return { totp: totp.n > 0, passkeys: keys.n };
}

export async function hasSecondFactor(db: Queryable, userId: string): Promise<boolean> {
  const factors = await secondFactorsOf(db, userId);
  return factors.totp || factors.passkeys > 0;
}

/** Operators named in ADMIN_EMAILS, who must turn on two-factor sign-in before using the app. */
export function isAdmin(email: string, adminEmails: readonly string[]): boolean {
  return adminEmails.includes(email);
}

/** Locks the user's row until the surrounding transaction ends, so account changes that must not interleave run one after another. */
export async function lockUser(tx: Queryable, userId: string): Promise<void> {
  await tx.select().from(users).where(eq(users.id, userId)).for('update');
}
