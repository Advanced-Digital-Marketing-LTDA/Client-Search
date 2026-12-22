import { eq, sql } from 'drizzle-orm';
import { signedIn } from '#lib/server/auth/requests.js';
import { businessProfiles, memberships, searches, workspaces } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { PageServerLoad } from './$types';

/** What someone has to do before finds come in. Only the owner can fill in the profile and build searches. */
function nextStep(owner: boolean, hasBusiness: boolean, hasSearches: boolean): 'business' | 'search' | null {
  if (!owner) return null;
  if (!hasBusiness) return 'business';
  return hasSearches ? null : 'search';
}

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
  return { email: user.email, workspaces: rows.map(({ role, hasBusiness, hasSearches, ...workspace }) => ({ ...workspace, toDo: nextStep(role === 'owner', hasBusiness, hasSearches) })) };
};
