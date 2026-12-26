import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ClaudeDeclined, type Claude } from '../ai/claude.js';
import { judgeDesign } from '../ai/design.js';
import { claudeOf } from '../assistant.js';
import { holdWorkspace } from '../billing/credits.js';
import { askForPhoto } from '../browser/studio.js';
import type { Queryable } from '../db/client.js';
import { websiteChecks, websites } from '../db/schema.js';
import { enqueueJob } from '../jobs/queue.js';
import { countUsage } from '../runner/runs.js';
import { DAY_MS } from '../search/window.js';
import { leadsAway } from './addresses.js';
import { endCheck, queueCheck, RETRY_JOB, stillCounts, WEBSITE_CREDITS } from './checks.js';
import { keyRefused } from './runs.js';
import { keyOf, stillOn, type MapContext } from './searches.js';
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

/** What Claude makes of a homepage's pictures, and whether it did: one it turns down could not be checked. */
async function judge(claude: Claude, logger: Logger, signal: AbortSignal, pictures: { desktop: Buffer; phone: Buffer }): Promise<{ found: Found; judged: boolean }> {
  try {
    const { page, score, reasons } = await judgeDesign(claude, logger, signal, pictures);
    return { found: { state: page === 'website' ? 'scored' : page, score, reasons, ...pictures }, judged: true };
  } catch (err) {
    if (!(err instanceof ClaudeDeclined)) throw err;
    logger.warn({ err }, 'Website not scored: Claude turned it down');
    return { found: { state: 'blocked', score: null, reasons: [], ...pictures }, judged: false };
  }
}

/** Looks at a website, unless its last check still counts, which finds nothing new. */
async function look({ context, claude }: Check, homepage: string): Promise<{ found: Found | null; judged: boolean }> {
  const { db, logger, clock, signal } = context;
  const [known] = await db.select({ id: websites.id }).from(websites).where(and(eq(websites.homepage, homepage), stillCounts(clock())));
  if (known) return { found: null, judged: false };
  const opened = await openHomepage(context, homepage);
  return 'state' in opened ? { found: opened, judged: false } : judge(claude, logger, signal, opened);
}

/** Keeps what a look at a website found, in place of what was known of it. One that did not open is opened again a day later. */
async function keep(tx: Queryable, logger: Logger, homepage: string, found: Found, now: Date): Promise<void> {
  await tx.insert(websites).values({ homepage, ...found, checkedAt: now }).onConflictDoUpdate({ target: websites.homepage, set: { ...found, checkedAt: now } });
  if (found.state === 'unreached') await enqueueJob(tx, logger, { kind: RETRY_JOB, payload: { homepage }, runAt: new Date(now.getTime() + DAY_MS) });
}

/** Keeps what was found of a website and takes it off what is left of the check, in one go. Throws a CheckOver, which keeps nothing, when the check is over. */
async function record({ context: { db, logger, clock }, id, workspaceId, charged }: Check, homepage: string, { found, judged }: { found: Found | null; judged: boolean }): Promise<void> {
  await db.transaction(async tx => {
    await holdWorkspace(tx, workspaceId);
    const [check] = await tx.select({ id: websiteChecks.id }).from(websiteChecks).where(and(eq(websiteChecks.id, id), isNull(websiteChecks.outcome))).for('update');
    if (!check) throw new CheckOver();
    if (found !== null) await keep(tx, logger, homepage, found, clock());
    const taken = charged && judged ? WEBSITE_CREDITS : 0;
    await tx.update(websiteChecks).set({ remaining: sql`array_remove(${websiteChecks.remaining}, ${homepage})`, taken: sql`${websiteChecks.taken} + ${taken}`, progressedAt: clock() }).where(eq(websiteChecks.id, id));
    if (judged) await countUsage(tx, workspaceId, 'websites', { calls: 1, postsFetched: 0, credits: taken }, clock());
  });
  logger.debug({ checkId: id, state: found?.state, judged }, 'Website looked at');
}

/** The check a job is for with what it needs, or null when it has no key to go on with. Throws a CheckOver when it is over. */
async function checkOf(context: LookContext, id: string): Promise<{ check: Check; remaining: string[] } | null> {
  const [row] = await context.db.select().from(websiteChecks).where(and(eq(websiteChecks.id, id), isNull(websiteChecks.outcome)));
  if (!row) throw new CheckOver();
  const { workspaceId, holdId, remaining } = row;
  const charged = holdId !== null;
  const claude = stillOn(await keyOf(context, workspaceId, 'anthropic'), charged) === null ? null : await claudeOf(context, workspaceId);
  if (claude === null) {
    context.logger.warn({ workspaceId, checkId: id, charged }, 'Check of websites stopped: the key it was begun on is gone');
    return null;
  }
  return { check: { context, id, workspaceId, charged, claude: claude.reading }, remaining };
}

/** Works on a check until it ends or its slice of time is over, and queues what is left of it. */
async function work(context: LookContext, id: string): Promise<void> {
  const { db, logger, clock } = context;
  const until = clock().getTime() + SLICE_MS;
  const going = await checkOf(context, id);
  if (going === null) {
    await endCheck({ db, logger, now: clock() }, id, 'key-refused');
    return;
  }
  for (const homepage of going.remaining) {
    if (clock().getTime() >= until) {
      await queueCheck(db, logger, id, clock());
      return;
    }
    await record(going.check, homepage, await look(going.check, homepage));
  }
  await endCheck({ db, logger, now: clock() }, id, 'done');
}

/**
 * Gets on with a check of websites: opens each homepage, has Claude judge what it shows, and keeps that. What it found
 * is kept website by website, so a check that fails keeps and charges what it got. Throws, after ending it, when it fails.
 */
export async function runWebsiteCheck(context: LookContext, job: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const { checkId } = z.object({ checkId: z.uuid() }).parse(job);
  try {
    await work(context, checkId);
  } catch (err) {
    if (err instanceof CheckOver) {
      logger.info({ checkId }, 'Check of websites stopped: it was ended meanwhile');
      return;
    }
    logger.error({ checkId, err }, 'Check of websites failed');
    await endCheck({ db, logger, now: clock() }, checkId, keyRefused(err) ? 'key-refused' : 'failed');
    throw err;
  }
}

/** Opens a homepage again that did not open a day ago. One that still does not is down; one that does may be checked anew. */
export async function retryWebsite(context: Pick<LookContext, 'db' | 'logger' | 'camera' | 'signal' | 'clock'>, job: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const { homepage } = z.object({ homepage: z.string() }).parse(job);
  const isUnreached = and(eq(websites.homepage, homepage), eq(websites.state, 'unreached'));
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
