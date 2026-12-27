import { and, desc, eq, gt, inArray, isNotNull, isNull, max, ne, notExists, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { MOST_WEBSITES, type CheckOutcome } from '../../map.js';
import { CHECK_HOLD, holdCredits, lockCredits } from '../billing/credits.js';
import type { Books } from '../billing/desk.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { businesses, websiteChecks, websites, workspaceBusinesses } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import { DAY_MS } from '../search/window.js';
import { TYPED_LENGTH, typedHomepages } from './addresses.js';
import { isLost, keyOf, settle, withKey, type MapContext, type NotBegun } from './searches.js';

/** The job that gets on with a check of websites, and the one that opens a homepage again that did not open. */
export const CHECK_JOB = 'website-check';
export const RETRY_JOB = 'website-retry';
/** The reason of the charge for a check of websites. */
export const CHECK_REASON = 'website check';
/** The credits it takes to have Claude judge one website. */
export const WEBSITE_CREDITS = 1;
/** How long what a check found of a website counts. */
export const CHECKED_MS = 30 * DAY_MS;
/** By when a homepage that did not open is opened again. One that was not may be checked anew. */
export const RETRIED_MS = 2 * DAY_MS;

const MOST_TEXTS: ReadonlySet<string> = new Set(MOST_WEBSITES.map(String));

/** What the form that checks the websites on the list must hold: how many at most, and of which search, or of all. */
export const checkForm = z.object({
  most: z
    .string()
    .refine(most => MOST_TEXTS.has(most), 'Pick how many websites to check.')
    .transform(Number),
  search: z.union([z.literal(''), z.uuid('Pick a search from the list.')])
});

/** What the form that adds websites must hold: their addresses, one on a line. */
export const typedForm = z.object({
  addresses: z
    .string()
    .max(TYPED_LENGTH, 'These addresses are too long.')
    .transform((text, context) => {
      const typed = typedHomepages(text);
      if ('homepages' in typed) return typed.homepages;
      context.addIssue(typed.problem);
      return z.NEVER;
    })
});

/** Queues the next job of a check, with the homepages it passed over. It is tried once: a check that fails is over, and its user can check again. */
export const queueCheck = (tx: Queryable, logger: Logger, { checkId, passed }: { checkId: string; passed: readonly string[] }, runAt: Date) => enqueueJob(tx, logger, { kind: CHECK_JOB, payload: { checkId, passed }, runAt, maxAttempts: 1 });

/** The websites whose last check still counts. */
export const stillCounts = (now: Date): SQL => gt(websites.checkedAt, sql`case when ${websites.state} = 'unreached' then ${new Date(now.getTime() - RETRIED_MS)}::timestamptz else ${new Date(now.getTime() - CHECKED_MS)}::timestamptz end`);

/** The open businesses on a workspace's list, not hidden, whose website was not checked lately; of one search, when given. */
const unchecked = (db: Queryable, workspaceId: string, search: string, now: Date) =>
  and(
    eq(workspaceBusinesses.workspaceId, workspaceId),
    ne(workspaceBusinesses.status, 'hidden'),
    eq(businesses.closed, false),
    isNotNull(businesses.homepage),
    search === '' ? undefined : eq(workspaceBusinesses.searchId, search),
    notExists(db.select({ id: websites.id }).from(websites).where(and(eq(websites.homepage, businesses.homepage), stillCounts(now))))
  );

/** Saves a check of these homepages and queues it. The caller has locked the workspace's credits. */
async function begin(tx: Queryable, { logger, clock }: MapContext, { workspaceId, homepages, charged }: { workspaceId: string; homepages: string[]; charged: boolean }): Promise<{ websites: number } | 'busy' | 'no-credits'> {
  const now = clock();
  const [running] = await tx.select({ id: websiteChecks.id }).from(websiteChecks).where(and(eq(websiteChecks.workspaceId, workspaceId), isNull(websiteChecks.outcome)));
  if (running) return 'busy';
  const holdId = charged ? await holdCredits(tx, logger, { workspaceId, credits: homepages.length * WEBSITE_CREDITS, reason: CHECK_HOLD }, now) : null;
  if (charged && holdId === null) return 'no-credits';
  const { id } = single(await tx.insert(websiteChecks).values({ workspaceId, holdId, total: homepages.length, remaining: homepages, createdAt: now, progressedAt: now }).returning({ id: websiteChecks.id }));
  await queueCheck(tx, logger, { checkId: id, passed: [] }, now);
  logger.info({ workspaceId, checkId: id, websites: homepages.length }, 'Check of websites begun');
  return { websites: homepages.length };
}

/** Why no check was begun. */
export type NoCheck = 'busy' | NotBegun;

/** Begins a check of the websites on a workspace's list that were not checked lately, those of the businesses with the most reviews first. Tells how many, or why it did not. */
export const checkListed = async (context: MapContext, workspaceId: string, { most, search }: z.output<typeof checkForm>): Promise<{ websites: number } | 'nothing' | NoCheck> =>
  withKey(context, workspaceId, await keyOf(context, workspaceId, 'anthropic'), async (tx, charged) => {
    const rows = await tx
      .select({ homepage: sql<string>`${businesses.homepage}` })
      .from(workspaceBusinesses)
      .innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId))
      .where(unchecked(tx, workspaceId, search, context.clock()))
      .groupBy(businesses.homepage)
      .orderBy(desc(max(businesses.reviews)), businesses.homepage)
      .limit(most);
    return rows.length === 0 ? 'nothing' : begin(tx, context, { workspaceId, homepages: rows.map(({ homepage }) => homepage), charged });
  });

/** Rolls a transaction back and tells why. */
class NotAdded extends Error {
  constructor(readonly why: 'busy' | 'no-credits') {
    super(why);
  }
}

/** Puts the businesses these homepages are of on a workspace's list. An open one it has already, from any source, is not added twice, and is new again if it was hidden. */
async function addTyped(tx: Queryable, workspaceId: string, homepages: readonly string[], now: Date): Promise<void> {
  const has = await tx.select({ businessId: businesses.id, homepage: businesses.homepage }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(businesses.closed, false), inArray(businesses.homepage, [...homepages])));
  await tx.update(workspaceBusinesses).set({ status: 'new' }).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(workspaceBusinesses.status, 'hidden'), inArray(workspaceBusinesses.businessId, has.map(({ businessId }) => businessId))));
  const had = new Set(has.map(({ homepage }) => homepage));
  // In one order everywhere, so two users who type the same ones cannot deadlock.
  const missing = homepages.filter(homepage => !had.has(homepage)).toSorted((one, other) => (one < other ? -1 : 1));
  if (missing.length === 0) return;
  const added = await tx
    .insert(businesses)
    .values(missing.map(homepage => ({ source: 'typed' as const, sourceId: homepage, name: new URL(homepage).hostname.replace(/^www\./, ''), website: homepage, websiteKind: 'own' as const, reviews: 0, closed: false, fetchedAt: now })))
    .onConflictDoUpdate({ target: [businesses.source, businesses.sourceId], set: { fetchedAt: now } })
    .returning({ businessId: businesses.id });
  await tx.insert(workspaceBusinesses).values(added.map(({ businessId }) => ({ workspaceId, businessId, createdAt: now })));
}

/** Adds the homepages a user typed to their list and begins a check of those not checked lately. Tells how many that is, or why it added none. */
export async function checkTyped(context: MapContext, workspaceId: string, homepages: readonly string[]): Promise<{ websites: number } | NoCheck> {
  try {
    return await withKey(context, workspaceId, await keyOf(context, workspaceId, 'anthropic'), async (tx, charged) => {
      const now = context.clock();
      await addTyped(tx, workspaceId, homepages, now);
      const known = await tx.select({ homepage: websites.homepage }).from(websites).where(and(inArray(websites.homepage, [...homepages]), stillCounts(now)));
      const left = homepages.filter(homepage => !known.some(each => each.homepage === homepage));
      context.logger.info({ workspaceId, typed: homepages.length, checkedBefore: known.length }, 'Websites typed in');
      if (left.length === 0) return { websites: 0 };
      const begun = await begin(tx, context, { workspaceId, homepages: left, charged });
      if (typeof begun === 'string') throw new NotAdded(begun);
      return begun;
    });
  } catch (err) {
    if (!(err instanceof NotAdded)) throw err;
    context.logger.info({ workspaceId, why: err.why }, 'Websites not added: no check of them can begin');
    return err.why;
  }
}

/** Ends a check, unless it is over already, and charges what it took. Returns whether it did. */
export async function endCheck({ db, logger, now }: Books, checkId: string, outcome: CheckOutcome): Promise<boolean> {
  return db.transaction(async tx => {
    const isRunning = and(eq(websiteChecks.id, checkId), isNull(websiteChecks.outcome));
    const [found] = await tx.select({ workspaceId: websiteChecks.workspaceId }).from(websiteChecks).where(isRunning);
    if (found) await lockCredits(tx, found.workspaceId);
    // Read again once its turn has come, since it may have ended or taken more meanwhile.
    const [check] = await tx.select().from(websiteChecks).where(isRunning).for('update');
    if (!check) {
      logger.info({ checkId, outcome }, 'Check of websites not ended: it is over already');
      return false;
    }
    await settle(tx, check, { hold: CHECK_HOLD, reason: CHECK_REASON }, now);
    await tx.update(websiteChecks).set({ holdId: null, outcome, progressedAt: now }).where(eq(websiteChecks.id, checkId));
    logger.info({ workspaceId: check.workspaceId, checkId, outcome, total: check.total, left: check.remaining.length, taken: check.taken }, 'Check of websites ended');
    return true;
  });
}

/** Ends the checks that were lost with their server, which have no job left to go on with. The worker runs it. */
export async function dropLostChecks(books: Books, signal: AbortSignal): Promise<void> {
  const { db, logger, now } = books;
  const lost = await db.select({ checkId: websiteChecks.id }).from(websiteChecks).where(and(isNull(websiteChecks.outcome), isLost({ kinds: [CHECK_JOB], field: 'checkId', id: websiteChecks.id, progressedAt: websiteChecks.progressedAt }, now)));
  await eachAlone(logger, 'end a lost check of websites', lost, signal, async ({ checkId }) => {
    if (await endCheck(books, checkId, 'lost')) logger.warn({ checkId }, 'A check of websites was lost with its server; what it did not use is given back');
  });
}

/** How a workspace's latest check stands, or null before its first, and how many websites on its list were not checked lately. */
export async function checksOf(db: Queryable, logger: Logger, workspaceId: string, now: Date) {
  const { total, taken, outcome } = websiteChecks;
  const [latest] = await db
    .select({ total, taken, outcome, checked: sql`${total} - cardinality(${websiteChecks.remaining})`.mapWith(Number) })
    .from(websiteChecks)
    .where(eq(websiteChecks.workspaceId, workspaceId))
    .orderBy(desc(websiteChecks.createdAt), desc(websiteChecks.id))
    .limit(1);
  const { left } = single(await db.select({ left: sql`count(distinct ${businesses.homepage})`.mapWith(Number) }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(unchecked(db, workspaceId, '', now)));
  logger.debug({ workspaceId, left, outcome: latest?.outcome }, 'Checks of websites read');
  return { latest: latest ?? null, left };
}
