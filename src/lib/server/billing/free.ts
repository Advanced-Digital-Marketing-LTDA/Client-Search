import type { Handle } from '@sveltejs/kit/hooks';
import type { Logger } from 'pino';
import type { User } from '../auth/users.js';
import type { Database } from '../db/client.js';
import { ownedWorkspaceOf } from '../workspaces.js';
import { startLifetime } from './lifetime.js';

/** Who is signed in to the end with a confirmed email, or null. */
function confirmedUser({ user, session }: App.Locals): User | null {
  if (!user?.emailVerifiedAt) return null;
  return session?.stage === 'signed_in' ? user : null;
}

/** Moves the workspace the user owns to its own keys, unless it runs on them. */
async function makeFree(db: Database, log: Logger, userId: string): Promise<void> {
  const workspace = await ownedWorkspaceOf(db, log, userId);
  if (!workspace) return log.warn({ userId }, 'Free account not set up: its user owns no workspace');
  if (workspace.lifetime) return log.debug({ userId, workspaceId: workspace.id }, 'Free account set up already');
  const started = await db.transaction(tx => startLifetime(tx, log, workspace.id, new Date()));
  if (started) log.info({ userId, workspaceId: workspace.id }, 'Free account: its workspace runs on its own keys, without credits');
}

/**
 * Gives the accounts named in FREE_ACCOUNT_EMAILS what the lifetime plan gives, unpaid, before the page they open:
 * their workspace runs on the provider keys they save and uses no credits. None of the places for sale is taken.
 * Only an email its user has confirmed counts. Runs after the hook that reads the session.
 */
export function createFreeHandle(database: () => Database, freeEmails: () => readonly string[]): Handle {
  return async ({ event, resolve }) => {
    const user = confirmedUser(event.locals);
    if (user && freeEmails().includes(user.email)) {
      try {
        await makeFree(database(), event.locals.log, user.id);
      } catch (err) {
        event.locals.log.error({ err, userId: user.id }, 'Free account not set up');
        throw err;
      }
    }
    return resolve(event);
  };
}
