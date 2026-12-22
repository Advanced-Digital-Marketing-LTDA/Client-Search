import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from './db/client.js';
import { memberships, workspaces } from './db/schema.js';

export interface OwnedWorkspace {
  id: string;
  /** Whether it bought the lifetime plan. */
  lifetime: boolean;
  /** Whether it had its free preview of a search. */
  previewed: boolean;
}

/**
 * The workspace a user owns, or null for one who only belongs to another's. Sign-up gives each user one; a user who
 * owns several fails loudly, so a page never changes one it picked at random.
 */
export async function ownedWorkspaceOf(db: Queryable, logger: Logger, userId: string): Promise<OwnedWorkspace | null> {
  const rows = await db
    .select({ id: workspaces.id, lifetimeAt: workspaces.lifetimeAt, previewedAt: workspaces.previewedAt })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.role, 'owner')));
  if (rows.length > 1) {
    logger.error({ userId, owned: rows.length }, 'User owns more than one workspace');
    throw new Error(`User ${userId} owns ${rows.length} workspaces; a page that changes one must name it`);
  }
  const [row] = rows;
  logger.debug({ userId, workspaceId: row?.id ?? null }, 'Owned workspace read');
  return row ? { id: row.id, lifetime: row.lifetimeAt !== null, previewed: row.previewedAt !== null } : null;
}
