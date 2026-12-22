import { eq, sql } from 'drizzle-orm';
import { signedIn } from '#lib/server/auth/requests.js';
import { businessProfiles, memberships, searches, workspaces } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { user } = signedIn(event);
  const rows = await webDatabase()
    .db.select({
      id: workspaces.id,
      name: workspaces.name,
      role: memberships.role,
      hasBusiness: sql<boolean>`exists (select 1 from ${businessProfiles} where ${businessProfiles.workspaceId} = ${workspaces.id})`,
      hasSearches: sql<boolean>`exists (select 1 from ${searches} where ${searches.workspaceId} = ${workspaces.id})`
    })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(eq(memberships.userId, user.id));
  // Only the owner can fill in the profile and build searches.
  return { email: user.email, workspaces: rows.map(({ role, hasBusiness, hasSearches, ...workspace }) => ({ ...workspace, toDo: role !== 'owner' ? null : !hasBusiness ? ('business' as const) : !hasSearches ? ('search' as const) : null })) };
};
