import { and, eq } from 'drizzle-orm';
import type { Queryable } from './db/client.js';
import { memberships, workspaces } from './db/schema.js';

export interface OwnedWorkspace {
  id: string;
  /** Whether it bought the lifetime plan. */
  lifetime: boolean;
}

/** The workspace a user owns, or null for one who only belongs to another's. */
export async function ownedWorkspaceOf(db: Queryable, userId: string): Promise<OwnedWorkspace | null> {
  const [row] = await db
    .select({ id: workspaces.id, lifetimeAt: workspaces.lifetimeAt })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.role, 'owner')));
  return row ? { id: row.id, lifetime: row.lifetimeAt !== null } : null;
}
