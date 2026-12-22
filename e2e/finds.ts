import { and, eq } from 'drizzle-orm';
import { connect, type Database } from '../src/lib/server/db/client.js';
import { finds, findScores, memberships, replyIdeas, searches, users, workspaceFinds } from '../src/lib/server/db/schema.js';
import { newFind } from '../src/lib/server/testing/finds.js';
import { captureLogs } from '../src/lib/server/testing/log-capture.js';

/** Does `work` on the database of the app under test, with the workspace a user owns. */
async function inWorkspaceOf<T>(email: string, work: (db: Database, owned: { workspaceId: string }) => Promise<T>): Promise<T> {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) throw new Error('Set E2E_DATABASE_URL to the DATABASE_URL of the app under test');
  const { hostname } = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`E2E_DATABASE_URL names a database on ${hostname}; these tests write finds to it, so it must be on this machine`);
  const { db, pool } = connect(url, captureLogs().logger, { applicationName: 'clientsearch-e2e', max: 1 });
  try {
    const [owned] = await db
      .select({ workspaceId: memberships.workspaceId })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(users.email, email), eq(memberships.role, 'owner')));
    if (!owned) throw new Error(`No workspace belongs to ${email}`);
    return await work(db, owned);
  } finally {
    await pool.end();
  }
}

/** Stores a reply idea for the find with this link, as when another tab had Claude write it. */
export async function giveReply(email: string, link: string, text: string): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    const [find] = await db.select({ findId: finds.id }).from(finds).where(eq(finds.url, link));
    if (!find) throw new Error(`No find has the link ${link}`);
    await db.insert(replyIdeas).values({ ...owned, ...find, text, startedAt: new Date(), writtenAt: new Date() });
  });
}

/** Stores finds with these titles in the workspace a user owns, as the worker would after its search "Pools", which is paused, newest first. Returns their links. */
export async function giveFinds(email: string, titles: readonly string[]): Promise<string[]> {
  return inWorkspaceOf(email, async (db, owned) => {
    const [search] = await db.insert(searches).values({ ...owned, name: 'Pools', offer: 'Custom pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: new Date() }).returning({ id: searches.id });
    const links: string[] = [];
    for (const [at, title] of titles.entries()) {
      const { id, url: link } = await newFind(db);
      await db.update(finds).set({ title, publishedAt: new Date(Date.now() - (at + 1) * 3_600_000) }).where(eq(finds.id, id));
      await db.insert(workspaceFinds).values({ ...owned, findId: id, searchId: search!.id });
      await db.insert(findScores).values({ ...owned, findId: id, type: 'request', intent: 90 - at, summary: 'Wants a pool built.', location: 'Austin', budget: '$50,000', scoredAt: new Date() });
      links.push(link);
    }
    return links;
  });
}
