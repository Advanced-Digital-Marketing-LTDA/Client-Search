import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PlatformId } from '../src/lib/search/sites.js';
import { joinCommunities } from '../src/lib/server/communities.js';
import { dispatchAlerts } from '../src/lib/server/alerts/dispatch.js';
import { EMAIL_JOB, sendAlert } from '../src/lib/server/alerts/email.js';
import { PUSH_JOB, sendPush } from '../src/lib/server/alerts/push.js';
import { emailFields } from '../src/lib/server/alerts/settings.js';
import { connect, type Database } from '../src/lib/server/db/client.js';
import { single } from '../src/lib/server/db/rows.js';
import { actions, clients, creditEntries, finds, findScores, jobs, mapSearches, mapSightings, mapWatches, memberships, pushDevices, replyIdeas, searches, searchUsageDays, sessions, telegramChats, usageDays, users, websiteChecks, workspaceFinds } from '../src/lib/server/db/schema.js';
import type { FindStatus } from '../src/lib/server/finds.js';
import { LOOKS_JOB } from '../src/lib/server/jobs/kinds.js';
import { claimJob, completeJob, enqueueJob } from '../src/lib/server/jobs/queue.js';
import { LEASE_MS } from '../src/lib/server/jobs/worker.js';
import { createMailer } from '../src/lib/server/mail/mailer.js';
import { CHECK_JOB } from '../src/lib/server/map/checks.js';
import { INSTAGRAM_JOB, MAP_JOB, OPENINGS_JOB } from '../src/lib/server/map/searches.js';
import { LOOK_JOB } from '../src/lib/server/map/watches.js';
import { makeReports } from '../src/lib/server/reports.js';
import { deleteSearch } from '../src/lib/server/runner/searches.js';
import { TEST_PUSH } from '../src/lib/server/testing/alerts.js';
import { addPost, joinAt } from '../src/lib/server/testing/communities.js';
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

/** Takes more credits from a user's workspace than it has, as a run that found more than it set credits aside for does. */
export async function overdraw(email: string, credits: number): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    await db.insert(creditEntries).values({ ...owned, amount: -credits, reason: 'search run' });
  });
}

/** Has a user's workspace run a search on Exa each day, which took `calls` searches at 14 credits each and wrote a reply idea so far this month. One of those was for a search it deleted. */
export async function useExa(email: string, calls: number): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    const saveNamed = async (name: string) =>
      single(await db.insert(searches).values({ ...owned, name, phrases: ['need a pool'], exclusions: [], routes: [{ provider: 'exa', sites: ['reddit'] }], lookBack: '24h', frequency: '1d' }).returning({ id: searches.id })).id;
    const [kept, deleted] = [await saveNamed('Pools'), await saveNamed('Spas')];
    const used = (calls: number) => ({ day: new Date().toISOString().slice(0, 10), calls, postsFetched: 0, credits: calls * 14 });
    await db.insert(usageDays).values({ ...owned, ...used(calls), provider: 'exa' });
    await db.insert(searchUsageDays).values([{ searchId: kept, ...used(calls - 1) }, { searchId: deleted, ...used(1) }]);
    await deleteSearch(db, captureLogs().logger, owned.workspaceId, deleted);
    await db.insert(creditEntries).values([{ ...owned, amount: 200, reason: 'test grant' }, { ...owned, amount: -calls * 14, reason: 'search run' }, { ...owned, amount: -1, reason: 'reply idea' }]);
  });
}

/** Gives a user's workspace a post to answer in each of these communities, and returns the ids of the communities. */
export async function givePosts(email: string, places: readonly string[]): Promise<string[]> {
  return inWorkspaceOf(email, async (db, owned) => {
    const ids: string[] = [];
    for (const place of places) {
      const communityId = await joinAt(db, owned.workspaceId, place);
      await addPost(db, { ...owned, communityId }, communityId);
      ids.push(communityId);
    }
    return ids;
  });
}

const sessionsOf = (db: Database, email: string) => db.select({ id: sessions.id }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(users.email, email));

/** Puts a user's map, Instagram and job searches, looks for new listings and checks of websites before all else in the worker's queue, where searches of other tests may wait on public feeds. */
export async function runMapNext(email: string): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    const searched = db.select({ id: sql`${mapSearches.id}::text` }).from(mapSearches).where(eq(mapSearches.workspaceId, owned.workspaceId));
    const checked = db.select({ id: sql`${websiteChecks.id}::text` }).from(websiteChecks).where(eq(websiteChecks.workspaceId, owned.workspaceId));
    await db.update(jobs).set({ runAt: new Date(0) }).where(and(inArray(jobs.kind, [MAP_JOB, INSTAGRAM_JOB, OPENINGS_JOB, CHECK_JOB, LOOK_JOB]), eq(jobs.status, 'queued'), inArray(sql`coalesce(${jobs.payload}->>'searchId', ${jobs.payload}->>'checkId')`, searched.unionAll(checked))));
  });
}

/** Makes it a day later for the looks for new listings of a user, with one business the last look did not see, and has the worker begin the next. */
export async function newOnMap(email: string, business: string): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    const watched = db.select({ id: mapWatches.searchId }).from(mapWatches).where(eq(mapWatches.workspaceId, owned.workspaceId));
    await db.delete(mapSightings).where(and(inArray(mapSightings.searchId, watched), eq(mapSightings.sourceId, business)));
    await db.update(mapWatches).set({ nextLookAt: new Date() }).where(eq(mapWatches.workspaceId, owned.workspaceId));
    await enqueueJob(db, captureLogs().logger, { kind: LOOKS_JOB, payload: {}, runAt: new Date(0) });
  });
}

/** Ends the notifications of a user's devices, as the worker does when their push service says they are gone. */
export async function endDevices(email: string): Promise<void> {
  await inWorkspaceOf(email, async db => {
    await db.update(pushDevices).set({ endedAt: new Date() }).where(inArray(pushDevices.sessionId, sessionsOf(db, email)));
  });
}

/** Moves what a user did to the month before last, which is over wherever a client is, and makes the reports, as the worker does. */
export async function endMonth(email: string): Promise<void> {
  await inWorkspaceOf(email, async (db, owned) => {
    const now = new Date();
    const past = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15));
    await db.update(actions).set({ doneAt: past, day: past.toISOString().slice(0, 10) }).where(eq(actions.workspaceId, owned.workspaceId));
    await makeReports(db, captureLogs().logger, now, new AbortController().signal);
  });
}

/** Ends a user's chat with the Telegram bot, as Telegram does when they block it. */
export async function endChat(email: string): Promise<void> {
  await inWorkspaceOf(email, async db => {
    await db.update(telegramChats).set({ endedAt: new Date() }).where(inArray(telegramChats.userId, db.select({ id: users.id }).from(users).where(eq(users.email, email))));
  });
}

/** Moves the address of a user's devices to a stand-in for their push service on this machine. */
export async function moveDevices(email: string, endpoint: string): Promise<void> {
  await inWorkspaceOf(email, async db => {
    await db.update(pushDevices).set({ endpoint }).where(inArray(pushDevices.sessionId, sessionsOf(db, email)));
  });
}

/** Makes the sales tasks of a user's clients due now, as their hour does. */
export async function makeTasksDue(email: string): Promise<void> {
  await inWorkspaceOf(email, async (db, { workspaceId }) => {
    await db.update(clients).set({ nextAt: new Date() }).where(eq(clients.workspaceId, workspaceId));
  });
}

/** Queues every alert of new finds that is due and sends the queued ones, as the app's worker does each minute; one running beside the suite may send some. */
export async function sendAlerts(email: string): Promise<void> {
  await inWorkspaceOf(email, async db => {
    const { logger } = captureLogs();
    const alerts = { mailer: createMailer(`smtp://127.0.0.1:${process.env.E2E_SMTP_PORT}`, 'ClientSearch <alerts@e2e.clientsearch.example>', logger), origin: new URL(process.env.APP_URL!).origin };
    const { signal } = new AbortController();
    await dispatchAlerts(db, logger, new Date());
    for (;;) {
      const now = new Date();
      const job = await claimJob(db, logger, { workerId: 'e2e', kinds: [EMAIL_JOB, PUSH_JOB], now, leaseMs: LEASE_MS });
      if (!job) return;
      if (job.kind === EMAIL_JOB) await sendAlert(db, alerts, job.payload, { job, logger, now });
      else await sendPush(db, TEST_PUSH, job.payload, { logger, now, signal });
      await completeJob(db, logger, job, new Date());
    }
  });
}

/** Where a find's post is and the platform it is kept under: in a subreddit when one is given, else on X with `onX`, or else at its own link on the open web. */
function placeOf({ id, url }: { id: string; url: string }, { subreddit, onX = false }: { subreddit?: string; onX?: boolean }): { link: string; site: PlatformId } {
  if (subreddit) return { link: `https://www.reddit.com/r/${subreddit}/comments/${id}/`, site: 'reddit' };
  return onX ? { link: `https://x.com/ana/status/${id}`, site: 'x' } : { link: url, site: 'web' };
}

/**
 * Stores finds with these titles in the workspace a user owns, as the worker would after its search "Pools", newest
 * first, and returns their links, in a subreddit when one is given or else on X with `onX`, kept under `platform` or else where the link is, with those in `low` under the search's smallest budget. They are of the user's own search named `of` instead when one is given. The search is paused, unless it is to email each find at once or to notify the user's
 * devices.
 */
export async function giveFinds(email: string, titles: readonly string[], { emailed = false, notified = false, status = 'new', low = [], platform, of, ...where }: { of?: string; emailed?: boolean; notified?: boolean; status?: FindStatus; subreddit?: string; onX?: boolean; low?: readonly string[]; platform?: PlatformId } = {}): Promise<string[]> {
  return inWorkspaceOf(email, async (db, owned) => {
    const search = of ? single(await db.select({ id: searches.id }).from(searches).where(and(eq(searches.workspaceId, owned.workspaceId), eq(searches.name, of)))) : single(await db.insert(searches).values({ ...owned, name: 'Pools', offer: 'Custom pools', minBudgets: [{ amount: 1_000, currency: 'USD', unit: 'project' }], phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', ...(emailed ? emailFields({ frequency: 'immediate' }, new Date()) : {}), notifySince: notified ? new Date() : null, pausedAt: emailed || notified ? null : new Date() }).returning({ id: searches.id }));
    const links: string[] = [];
    for (const [at, title] of titles.entries()) {
      const { id, url } = await newFind(db);
      const { link, site } = placeOf({ id, url }, where);
      const communityIn = await joinCommunities(db, captureLogs().logger, [{ url: link, site: 'reddit', workspaceIds: [owned.workspaceId] }]);
      await db.update(finds).set({ url: link, site: platform ?? site, title, publishedAt: new Date(Date.now() - (at + 1) * 3_600_000) }).where(eq(finds.id, id));
      await db.insert(workspaceFinds).values({ ...owned, findId: id, searchId: search.id, status, communityId: communityIn(owned.workspaceId, { url: link, site: 'reddit' }) });
      await db.insert(findScores).values({ ...owned, findId: id, type: 'request', intent: 90 - at, summary: 'Wants a pool built.', location: 'Austin', budget: '$50,000', budgetAmount: low.includes(title) ? 900 : 50_000, budgetUnit: 'project', budgetCurrency: 'USD', scoredAt: new Date() });
      links.push(link);
    }
    return links;
  });
}
