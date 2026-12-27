import { and, asc, eq, gte, lt, sql, sum } from 'drizzle-orm';
import type { Logger } from 'pino';
import { MONTH_DAYS } from '../search/estimate.js';
import { REPLY_REASON } from './assistant.js';
import type { Database, Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { creditEntries, searches, searchUsageDays, usageDays } from './db/schema.js';
import { PROVIDERS } from './providers/registry.js';
import { CREDITS } from './runner/plan.js';
import { type SavedSearch, searchesOf } from './runner/searches.js';
import { creditsOf, searchesOn } from './search-builder.js';
import { ADAPTERS } from './search/run.js';
import type { SearchProviderId, UsedProvider } from './search/adapter.js';
import { DAY_MS, isoDay } from './search/window.js';

/** A calendar month in UTC, from its start to the next one's. */
interface Month {
  from: Date;
  to: Date;
}

const inMonth = (day: typeof usageDays.day | typeof searchUsageDays.day, { from, to }: Month) => and(gte(day, isoDay(from)), lt(day, isoDay(to)));

const total = <Each>(list: readonly Each[], of: (each: Each) => number) => list.reduce((sum, each) => sum + of(each), 0);

const ENGINES = Object.keys(ADAPTERS) as SearchProviderId[];

/** What runs when it is asked for, rather than on a search's schedule. */
const ASKED = ['googlemaps', 'prismcrawl', 'openings', 'websites'] satisfies UsedProvider[];

/**
 * What each of a workspace's searches took in the month, beside what it is estimated to take, for those with either. A
 * query that several share runs for the oldest of them that is running, so after the first run of each it is counted
 * there alone, as it is estimated.
 */
async function bySearchOf(db: Queryable, { workspaceId, month, saved }: { workspaceId: string; month: Month; saved: readonly SavedSearch[] }, expectedOf: (running: readonly SavedSearch[]) => number) {
  const used = await db
    .select({ id: searches.id, searches: sum(searchUsageDays.calls).mapWith(Number), credits: sum(searchUsageDays.credits).mapWith(Number) })
    .from(searchUsageDays)
    .innerJoin(searches, eq(searches.id, searchUsageDays.searchId))
    .where(and(eq(searches.workspaceId, workspaceId), inMonth(searchUsageDays.day, month)))
    .groupBy(searches.id);
  // What the searches before each take together.
  let before = 0;
  return saved
    .map(({ id, name, pausedAt }, at) => {
      const together = pausedAt === null ? expectedOf(saved.slice(0, at + 1).filter(each => each.pausedAt === null)) : before;
      const expected = together - before;
      before = together;
      const { searches, credits } = used.find(each => each.id === id) ?? { searches: 0, credits: 0 };
      return { id, name, paused: pausedAt !== null, searches, credits, expected };
    })
    .filter(({ searches, expected }) => searches > 0 || expected > 0);
}

/**
 * What a workspace used in the calendar month, in UTC, of `now`, on each engine it searched or has a running search on and in each search,
 * beside what its running searches are estimated to take in a whole month as long. Paused searches run no more, so they are not in the estimate.
 */
export const usageOf = (db: Database, logger: Logger, workspaceId: string, now: Date) =>
  // As of one moment, so a run that ends meanwhile is in the totals and on its search, or in neither.
  db.transaction(tx => readUsage(tx, logger, workspaceId, now), { isolationLevel: 'repeatable read', accessMode: 'read only' });

async function readUsage(db: Queryable, logger: Logger, workspaceId: string, now: Date) {
  const [from, to] = [0, 1].map(later => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + later))) as [Date, Date];
  const month = { from, to };
  const all = await db
    .select({ engine: usageDays.provider, searches: sum(usageDays.calls).mapWith(Number), posts: sum(usageDays.postsFetched).mapWith(Number), credits: sum(usageDays.credits).mapWith(Number) })
    .from(usageDays)
    .where(and(eq(usageDays.workspaceId, workspaceId), inMonth(usageDays.day, month)))
    .groupBy(usageDays.provider)
    .orderBy(asc(usageDays.provider));
  const used = all.filter(({ engine }) => !(ASKED as string[]).includes(engine));
  /** What searches for businesses or job openings on a service, or checks of their websites, took. They run when asked, so nothing is estimated for them. */
  const foundOn = (service: (typeof ASKED)[number]) => {
    const { searches: calls, credits } = all.find(({ engine }) => engine === service) ?? { searches: 0, credits: 0 };
    return { calls, credits };
  };
  const [maps, instagram, openings, websites] = [foundOn('googlemaps'), foundOn('prismcrawl'), foundOn('openings'), foundOn('websites')];
  const unknown = used.filter(({ engine }) => !(ENGINES as string[]).includes(engine)).map(({ engine }) => engine);
  if (unknown.length > 0) logger.warn({ workspaceId, unknown }, 'Usage of engines the app no longer has is in the totals alone');
  const { replies } = single(
    await db
      .select({ replies: sql`coalesce(sum(-${creditEntries.amount}), 0)`.mapWith(Number) })
      .from(creditEntries)
      .where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, REPLY_REASON), gte(creditEntries.createdAt, from), lt(creditEntries.createdAt, to)))
  );
  const saved = await searchesOf(db, logger, workspaceId);
  const running = saved.filter(({ pausedAt }) => pausedAt === null);
  // An estimate is for a month of MONTH_DAYS days, and this one may have more or fewer.
  const share = (to.getTime() - from.getTime()) / DAY_MS / MONTH_DAYS;
  const expectedOn = (some: readonly SavedSearch[], id: SearchProviderId) => Math.round(searchesOn(some, id) * share);
  const engines = ENGINES.map(id => {
    const { searches, posts, credits } = used.find(({ engine }) => engine === id) ?? { searches: 0, posts: 0, credits: 0 };
    return { id, name: PROVIDERS[id].name, searches, posts, credits, expected: expectedOn(running, id) };
  }).filter(({ searches, expected }) => searches > 0 || expected > 0);
  const { credits, perPost } = creditsOf(running);
  const bySearch = await bySearchOf(db, { workspaceId, month, saved }, some => total(ENGINES, id => expectedOn(some, id)));
  const usage = {
    month: from,
    engines,
    bySearch,
    /** What was taken by searches deleted since, and by looking for posts to answer in communities. */
    elsewhere: { searches: total(used, each => each.searches) - total(bySearch, each => each.searches), credits: total(used, each => each.credits) - total(bySearch, each => each.credits) },
    replies,
    maps,
    instagram,
    openings,
    websites,
    searches: { used: total(used, each => each.searches), expected: total(engines, each => each.expected) },
    credits: {
      total: total(used, each => each.credits) + replies + maps.credits + instagram.credits + openings.credits + websites.credits,
      /** What searches took, without the X posts they read, as the estimate is. */
      used: total(engines, each => (CREDITS[each.id].perPost > 0 ? 0 : each.credits)),
      expected: Math.round(credits * share),
      perPost
    },
    paused: saved.length - running.length
  };
  logger.debug({ workspaceId, searches: usage.searches, credits: usage.credits }, 'Usage read');
  return usage;
}
