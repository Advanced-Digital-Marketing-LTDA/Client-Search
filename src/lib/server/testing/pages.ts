import { eq } from 'drizzle-orm';
import { createUser, type User } from '../auth/users.js';
import type { Connection, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, memberships } from '../db/schema.js';
import { uniqueEmail } from './auth.js';
import { captureLogs } from './log-capture.js';
import { outcomeOf, tokenFor, webEvent, type Outcome } from './web.js';

/** A new user who owns a workspace with so many credits. */
export async function newPageOwner(db: Queryable, credits = 0) {
  const user = await createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  return { user, workspaceId };
}

/** A load, a form action or an endpoint of a page. One the page does not have is undefined. */
export type PageHandler = ((ask: never) => unknown) | undefined;
/** Who asks a page, or nobody signed in, at which address, with the parts of it that vary, and the form they send. */
export interface PageAsk {
  user: User | undefined;
  path: string;
  params?: Record<string, string>;
  form?: Record<string, string>;
}

/** What a page's load, form action or endpoint answers. */
export async function askPage(connection: Connection, handler: PageHandler, { user, path, params = {}, form }: PageAsk): Promise<Outcome> {
  if (!handler) throw new Error(`${path} has no such action`);
  const event = await webEvent(connection, path, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(connection, user)), form });
  Object.assign(event, { params });
  return outcomeOf(() => handler(event as never));
}
