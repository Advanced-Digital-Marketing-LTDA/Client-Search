import { and, eq } from 'drizzle-orm';
import { connect } from '../src/lib/server/db/client.js';
import { finds, findScores, memberships, users, workspaceFinds } from '../src/lib/server/db/schema.js';
import { newFind } from '../src/lib/server/testing/finds.js';
import { captureLogs } from '../src/lib/server/testing/log-capture.js';

/** Stores finds with these titles in the workspace a user owns, as the worker would after a search, newest first. Returns their links. */
export async function giveFinds(email: string, titles: readonly string[]): Promise<string[]> {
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
    const links: string[] = [];
    for (const [at, title] of titles.entries()) {
      const { id, url: link } = await newFind(db);
      await db.update(finds).set({ title, publishedAt: new Date(Date.now() - (at + 1) * 3_600_000) }).where(eq(finds.id, id));
      await db.insert(workspaceFinds).values({ ...owned, findId: id });
      await db.insert(findScores).values({ ...owned, findId: id, type: 'request', intent: 90 - at, summary: 'Wants a pool built.', location: 'Austin', budget: '$50,000', scoredAt: new Date() });
      links.push(link);
    }
    return links;
  } finally {
    await pool.end();
  }
}
