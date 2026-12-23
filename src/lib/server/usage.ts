import { and, asc, eq, gte, lt, sql, sum } from 'drizzle-orm';
import type { Logger } from 'pino';
import { MONTH_DAYS } from '../search/estimate.js';
import { REPLY_REASON } from './assistant.js';
import type { Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { creditEntries, usageDays } from './db/schema.js';
import { PROVIDERS } from './providers/registry.js';
import { CREDITS } from './runner/plan.js';
import { searchesOf } from './runner/searches.js';
import { creditsOf, searchesOn } from './search-builder.js';
import { ADAPTERS } from './search/run.js';
import type { SearchProviderId } from './search/adapter.js';
import { DAY_MS, isoDay } from './search/window.js';

const ENGINES = Object.keys(ADAPTERS) as SearchProviderId[];

/**
 * What a workspace used in the calendar month, in UTC, of `now`, on each engine it searched or has a running search on,
 * beside what its running searches are estimated to take in a whole month as long. Paused searches run no more, so they are not in the estimate.
 */
export async function usageOf(db: Queryable, logger: Logger, workspaceId: string, now: Date) {
  const [from, to] = [0, 1].map(later => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + later))) as [Date, Date];
  const used = await db
    .select({ engine: usageDays.provider, searches: sum(usageDays.calls).mapWith(Number), posts: sum(usageDays.postsFetched).mapWith(Number), credits: sum(usageDays.credits).mapWith(Number) })
    .from(usageDays)
    .where(and(eq(usageDays.workspaceId, workspaceId), gte(usageDays.day, isoDay(from)), lt(usageDays.day, isoDay(to))))
    .groupBy(usageDays.provider)
    .orderBy(asc(usageDays.provider));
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
  const engines = ENGINES.map(id => {
    const { searches, posts, credits } = used.find(({ engine }) => engine === id) ?? { searches: 0, posts: 0, credits: 0 };
    return { id, name: PROVIDERS[id].name, searches, posts, credits, expected: Math.round(searchesOn(running, id) * share) };
  }).filter(({ searches, expected }) => searches > 0 || expected > 0);
  const { credits, perPost } = creditsOf(running);
  const total = <Each>(list: readonly Each[], of: (each: Each) => number) => list.reduce((sum, each) => sum + of(each), 0);
  const usage = {
    month: from,
    engines,
    replies,
    searches: { used: total(used, each => each.searches), expected: total(engines, each => each.expected) },
    credits: {
      total: total(used, each => each.credits) + replies,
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
