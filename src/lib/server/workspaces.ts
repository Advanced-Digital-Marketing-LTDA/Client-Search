import type { RequestEvent } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { signedIn } from './auth/requests.js';
import type { Queryable } from './db/client.js';
import { memberships, workspaces } from './db/schema.js';
import { webDatabase } from './db/web.js';
import { httpError } from './http-error.js';

export interface OwnedWorkspace {
  id: string;
  name: string;
  /** Whether it has the lifetime plan, bought or free. */
  lifetime: boolean;
  /** Whether it had its free preview of a search. */
  previewed: boolean;
  /** Whether stealth mode is on. */
  stealth: boolean;
}

/**
 * The workspace a user owns, or null for one who only belongs to another's. Sign-up gives each user one; a user who
 * owns several fails loudly, so a page never changes one it picked at random.
 */
export async function ownedWorkspaceOf(db: Queryable, logger: Logger, userId: string): Promise<OwnedWorkspace | null> {
  const rows = await db
    .select({ id: workspaces.id, name: workspaces.name, lifetimeAt: workspaces.lifetimeAt, previewedAt: workspaces.previewedAt, stealthSince: workspaces.stealthSince })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.role, 'owner')));
  if (rows.length > 1) {
    logger.error({ userId, owned: rows.length }, 'User owns more than one workspace');
    throw new Error(`User ${userId} owns ${rows.length} workspaces; a page that changes one must name it`);
  }
  const [row] = rows;
  logger.debug({ userId, workspaceId: row?.id ?? null }, 'Owned workspace read');
  return row ? { id: row.id, name: row.name, lifetime: row.lifetimeAt !== null, previewed: row.previewedAt !== null, stealth: row.stealthSince !== null } : null;
}

/** Whether a user belongs to a workspace, their own or another's. */
export async function inWorkspace(db: Queryable, userId: string): Promise<boolean> {
  return (await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, userId)).limit(1)).length > 0;
}

/** The workspace the signed-in user owns, whose searches, finds or plan only they may see and change. A member of another's is refused. */
export async function ownWorkspace(event: Pick<RequestEvent, 'locals'>, what: 'searches' | 'finds' | 'clients' | 'communities' | 'plan and credits' | 'usage'): Promise<OwnedWorkspace> {
  const { user } = signedIn(event);
  const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
  if (workspace) return workspace;
  event.locals.log.warn({ userId: user.id, what }, 'Refused: the user owns no workspace');
  httpError(event.locals, 403, `Only the workspace’s owner can see and change its ${what}.`);
}
