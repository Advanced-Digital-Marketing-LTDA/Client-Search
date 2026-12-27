import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ClaudeDeclined, ClaudeRefused, type Claude } from '../ai/claude.js';
import { judgeDesign } from '../ai/design.js';
import { claudeOf } from '../assistant.js';
import { holdWorkspace } from '../billing/credits.js';
import type { Books } from '../billing/desk.js';
import { askForPhoto, PhotoFailed } from '../browser/studio.js';
import type { Queryable } from '../db/client.js';
import { websiteChecks, websites } from '../db/schema.js';
import { enqueueJob } from '../jobs/queue.js';
import { countUsage } from '../runner/runs.js';
import { DAY_MS } from '../search/window.js';
import { leadsAway } from './addresses.js';
import { endCheck, queueCheck, RETRY_JOB, stillCounts, WEBSITE_CREDITS } from './checks.js';
import { keyRefused } from './runs.js';
import type { MapContext } from './searches.js';
import { SLICE_MS } from './sweep.js';

export interface LookContext extends MapContext {
  /** The socket the browser's container takes photos at. */
  camera: string;
  /** Where Claude is called. */
  claude: string;
  signal: AbortSignal;
}

/** A check that goes on. */
interface Check {
  context: LookContext;
  id: string;
  workspaceId: string;
  charged: boolean;
  claude: Claude;
}

/** How many websites one check passes over before it fails: that many are not each at fault. */
const MOST_PASSED = 3;

/** What a check's job holds: the check, and the homepages it passed over so far, which it does not open again. */
const checkJob = z.object({ checkId: z.uuid(), passed: z.array(z.string()) });

/** A check is over: it was ended while it worked. */
class CheckOver extends Error {}

/** What a look at a website found, as `websites` holds it. */
type Found = Omit<typeof websites.$inferInsert, 'id' | 'homepage' | 'checkedAt'>;

const NOTHING_SEEN = { score: null, reasons: [], desktop: null, phone: null };

/** Opens a homepage and says what its business has there, or gives its pictures when that takes a look at them. */
async function openHomepage({ logger, camera, signal }: Pick<LookContext, 'logger' | 'camera' | 'signal'>, homepage: string): Promise<Found | { desktop: Buffer; phone: Buffer }> {
  const photo = await askForPhoto(logger, camera, homepage, signal);
  if (leadsAway(photo.url)) return { state: 'elsewhere', ...NOTHING_SEEN };
  return photo.shown ? { desktop: photo.desktop, phone: photo.phone } : { state: 'unreached', ...NOTHING_SEEN };
}

/** What Claude makes of a homepage's pictures, and whether it did: one it refuses to look at could not be checked. */
async function judge(claude: Claude, logger: Logger, signal: AbortSignal, pictures: { desktop: Buffer; phone: Buffer }): Promise<{ found: Found; judged: boolean }> {
  try {
    const { page, score, reasons } = await judgeDesign(claude, logger, signal, pictures);
    return { found: { state: page === 'website' ? 'scored' : page, score, reasons, ...pictures }, judged: true };
  } catch (err) {
    if (!(err instanceof ClaudeRefused)) throw err;
    logger.warn({ err }, 'Website not scored: Claude refused to look at it');
    return { found: { state: 'blocked', score: null, reasons: [], ...pictures }, judged: false };
  }
}

/** Whether the last check of a website still counts. */
async function isChecked({ db, clock }: LookContext, homepage: string): Promise<boolean> {
  const known = await db.select({ id: websites.id }).from(websites).where(and(eq(websites.homepage, homepage), stillCounts(clock())));
  return known.length > 0;
}

/** Looks at a website, unless its last check still counts, which finds nothing new. */
async function look({ context, claude }: Check, homepage: string): Promise<{ found: Found | null; judged: boolean }> {
  if (await isChecked(context, homepage)) return { found: null, judged: false };
  const opened = await openHomepage(context, homepage);
  return 'state' in opened ? { found: opened, judged: false } : judge(claude, context.logger, context.signal, opened);
}

/** What a check that still goes on has as its row. */
const isGoingOn = (id: string) => and(eq(websiteChecks.id, id), isNull(websiteChecks.outcome));

/** Keeps what a look at a website found, in place of what was known of it. One that did not open is opened again a day later. */
async function keep(tx: Queryable, { logger, now }: Pick<Books, 'logger' | 'now'>, homepage: string, found: Found): Promise<void> {
  await tx.insert(websites).values({ homepage, ...found, checkedAt: now }).onConflictDoUpdate({ target: websites.homepage, set: { ...found, checkedAt: now } });
  if (found.state === 'unreached') await enqueueJob(tx, logger, { kind: RETRY_JOB, payload: { homepage, checkedAt: now.toISOString() }, runAt: new Date(now.getTime() + DAY_MS) });
}

/** Counts a website Claude judged as used, and returns the credits it takes. */
async function countJudged(tx: Queryable, { context, workspaceId, charged }: Check): Promise<number> {
  const credits = charged ? WEBSITE_CREDITS : 0;
  await countUsage(tx, workspaceId, 'websites', { calls: 1, postsFetched: 0, credits }, context.clock());
  return credits;
}

/** Keeps what was found of a website and takes it off what is left of the check, in one go. Throws a CheckOver, which keeps nothing, when the check is over. */
async function record(check: Check, homepage: string, { found, judged }: { found: Found | null; judged: boolean }): Promise<void> {
  const { context: { db, logger, clock }, id, workspaceId } = check;
  await db.transaction(async tx => {
    await holdWorkspace(tx, workspaceId);
    const [row] = await tx.select({ id: websiteChecks.id }).from(websiteChecks).where(isGoingOn(id)).for('update');
    if (!row) throw new CheckOver();
    if (found !== null) await keep(tx, { logger, now: clock() }, homepage, found);
    const taken = judged ? await countJudged(tx, check) : 0;
    await tx.update(websiteChecks).set({ remaining: sql`array_remove(${websiteChecks.remaining}, ${homepage})`, taken: sql`${websiteChecks.taken} + ${taken}`, progressedAt: clock() }).where(eq(websiteChecks.id, id));
  });
  logger.debug({ checkId: id, state: found?.state, judged }, 'Website looked at');
}

/** The check a job is for with what it needs, or null when it has no key to go on with. Throws a CheckOver when it is over. */
async function checkOf(context: LookContext, id: string): Promise<{ check: Check; remaining: string[] } | null> {
  const [row] = await context.db.select().from(websiteChecks).where(isGoingOn(id));
  if (!row) throw new CheckOver();
  const { workspaceId, holdId, remaining } = row;
  const charged = holdId !== null;
  const claude = await claudeOf(context, workspaceId);
  if (claude?.source !== (charged ? 'app' : 'workspace')) {
    context.logger.warn({ workspaceId, checkId: id, charged, now: claude?.source }, 'Check of websites stopped: the key it was begun on is gone');
    return null;
  }
  return { check: { context, id, workspaceId, charged, claude: claude.reading }, remaining };
}

/** Whether the browser or Claude failed at one website, rather than at all. */
const isOfOne = (err: unknown): boolean => err instanceof PhotoFailed || err instanceof ClaudeDeclined;

/** Looks at a website and keeps what that finds, or passes it over when the browser or Claude fails at this one alone. Throws when too many were passed over, or when more is wrong. */
async function lookOrPass(check: Check, homepage: string, passed: string[]): Promise<void> {
  try {
    await record(check, homepage, await look(check, homepage));
  } catch (err) {
    if (!isOfOne(err)) throw err;
    passed.push(homepage);
    if (passed.length === MOST_PASSED) throw err;
    check.context.logger.warn({ checkId: check.id, err }, 'Website passed over: it could not be checked');
  }
}

/** Works on a check until it ends or its slice of time is over, and queues what is left of it. */
async function work(context: LookContext, { checkId, passed }: z.infer<typeof checkJob>): Promise<void> {
  const { db, logger, clock } = context;
  const until = clock().getTime() + SLICE_MS;
  const going = await checkOf(context, checkId);
  if (going === null) {
    await endCheck({ db, logger, now: clock() }, checkId, 'key-refused');
    return;
  }
  for (const homepage of going.remaining.filter(each => !passed.includes(each))) {
    if (clock().getTime() >= until) {
      await queueCheck(db, logger, { checkId, passed }, clock());
      return;
    }
    await lookOrPass(going.check, homepage, passed);
  }
  await endCheck({ db, logger, now: clock() }, checkId, passed.length === 0 ? 'done' : 'failed');
}

/** Ends a check that failed, after logging why. */
async function endFailed({ db, logger, clock }: LookContext, checkId: string, err: unknown): Promise<void> {
  logger.error({ checkId, err }, 'Check of websites failed');
  await endCheck({ db, logger, now: clock() }, checkId, keyRefused(err) ? 'key-refused' : 'failed');
}

/**
 * Gets on with a check of websites: opens each homepage, has Claude judge what it shows, and keeps that. What it found
 * is kept website by website, so a check that fails keeps and charges what it got. A website it cannot be done with is
 * passed over and stays unchecked, and the check ends as failed. Throws, after ending it, when more than that fails.
 */
export async function runWebsiteCheck(context: LookContext, job: unknown): Promise<void> {
  const asked = checkJob.parse(job);
  const { checkId } = asked;
  try {
    await work(context, asked);
  } catch (err) {
    if (err instanceof CheckOver) {
      context.logger.info({ checkId }, 'Check of websites stopped: it was ended meanwhile');
      return;
    }
    await endFailed(context, checkId, err);
    throw err;
  }
}

/** What the job that opens a homepage again is told: which one, and when it did not open. */
const retryJob = z.object({ homepage: z.string(), checkedAt: z.iso.datetime().transform(at => new Date(at)) });

/** Opens a homepage again that did not open a day ago, unless it was checked since. One that still does not is down; one that does may be checked anew. */
export async function retryWebsite(context: Pick<LookContext, 'db' | 'logger' | 'camera' | 'signal' | 'clock'>, job: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const { homepage, checkedAt } = retryJob.parse(job);
  const isUnreached = and(eq(websites.homepage, homepage), eq(websites.state, 'unreached'), eq(websites.checkedAt, checkedAt));
  const [waiting] = await db.select({ id: websites.id }).from(websites).where(isUnreached);
  if (!waiting) {
    logger.debug('Homepage not opened again: it was checked meanwhile');
    return;
  }
  const opened = await openHomepage(context, homepage);
  if (!('state' in opened)) {
    await db.delete(websites).where(isUnreached);
    logger.info('Homepage opens again: it may be checked anew');
    return;
  }
  const state = opened.state === 'unreached' ? 'down' : opened.state;
  await db.update(websites).set({ ...opened, state, checkedAt: clock() }).where(isUnreached);
  logger.info({ state }, 'Homepage opened again');
}
