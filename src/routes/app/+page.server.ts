import { eq } from 'drizzle-orm';
import { signedIn } from '#lib/server/auth/requests.js';
import { memberships, workspaces } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { user } = signedIn(event);
  const rows = await webDatabase().db.select({ id: workspaces.id, name: workspaces.name, role: memberships.role }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(eq(memberships.userId, user.id));
  return { email: user.email, workspaces: rows };
};
