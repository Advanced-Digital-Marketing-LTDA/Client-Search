import type Anthropic from '@anthropic-ai/sdk';
import { and, eq, inArray, isNull, lte, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { claudeClient, ClaudeDeclined, ClaudeUnavailable } from './ai/claude.js';
import { draftSearch, type Draft, type Tried } from './ai/draft.js';
import { writeReply } from './ai/reply.js';
import { businessOf } from './business.js';
import type { Database, Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { creditEntries, finds, findScores, replyIdeas, searches, workspaceFinds, workspaces } from './db/schema.js';
import { resolveProviderKey, type KeySettings } from './providers/keys.js';
import type { KeySource } from './providers/registry.js';
import { creditBalance } from './runner/runs.js';
import { offer as searchOffer } from './runner/searches.js';

/** The credits a reply idea takes on the app's keys. */
export const REPLY_CREDITS = 1;
/** The reason of a reply idea's charge once it is written, and of the credit held for it until then. */
export const REPLY_REASON = 'reply idea';
export const REPLY_HOLD_REASON = 'reply idea hold';
/** How long Claude may take to answer someone who waits for it. */
export const ASSISTANT_TIMEOUT_MS = 60_000;
/** How long after it was started a reply idea with no text was lost with its server. It is past any answer. */
export const REPLY_LOST_MS = 2 * ASSISTANT_TIMEOUT_MS;

export interface AssistantContext {
  db: Database;
  logger: Logger;
  keys: KeySettings;
  /** Where Claude is called. */
  claude: string;
  /** How long Claude may take, in milliseconds. For a reply idea it is under `REPLY_LOST_MS`. */
  timeoutMs: number;
  signal: AbortSignal;
  clock: () => Date;
}

/** Claude on the key the workspace's plan uses, or null, after logging, when it has none. */
async function claudeOf({ db, logger, keys, claude }: AssistantContext, workspaceId: string): Promise<{ client: Anthropic; source: KeySource } | null> {
  const key = await resolveProviderKey(db, logger, keys, workspaceId, 'anthropic');
  if (key?.credentials.apiKey === undefined) {
    logger.warn({ workspaceId }, 'Claude not asked: the workspace has no Claude key');
    return null;
  }
  return { client: claudeClient(logger, claude, key.credentials.apiKey), source: key.source };
}

/** Makes a call to Claude that ends when the caller stops it or its time is up, which counts as Claude being unavailable. */
async function inTime<T>({ signal, timeoutMs }: AssistantContext, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await call(AbortSignal.any([signal, timeout]));
  } catch (err) {
    if (timeout.aborted && !signal.aborted) throw new ClaudeUnavailable(`Claude did not answer in ${timeoutMs} ms`, { cause: err });
    throw err;
  }
}

/** Drafts a search's buyer phrases and exclusions from its offer, and from what a preview of it taught when there is any, on the key the workspace's plan uses. It takes no credits. Throws, after logging, on an offer no search may have, and when Claude is busy, down or turns down the key. */
export async function draftFor(context: AssistantContext, workspaceId: string, offer: string, tried: Tried | null = null): Promise<Draft | 'no-key' | 'declined'> {
  const { logger } = context;
  const parsed = searchOffer.safeParse(offer);
  if (!parsed.success) {
    const reason = z.prettifyError(parsed.error);
    logger.warn({ workspaceId, reason }, 'Search not drafted: its offer is not valid');
    throw new Error(`Draft for workspace ${workspaceId} refused: ${reason}`);
  }
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return 'no-key';
  const business = await businessOf(context.db, logger, workspaceId);
  try {
    return await inTime(context, signal => draftSearch(claude.client, logger, signal, parsed.data, business, tried));
  } catch (err) {
    logger.warn({ workspaceId, err }, 'Search not drafted');
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}

/** Gives back the given credits held for reply ideas; one whose reply was written is no longer held. Returns their workspaces. */
async function releaseHeld(tx: Queryable, which: SQL | undefined): Promise<string[]> {
  const released = await tx.delete(creditEntries).where(and(which, eq(creditEntries.reason, REPLY_HOLD_REASON))).returning({ workspaceId: creditEntries.workspaceId });
  return released.map(({ workspaceId }) => workspaceId);
}

/**
 * Gives back what the given reply ideas that have no text took, and deletes them. Returns their finds. The holds go
 * first, as they do wherever both are changed: deleting a hold also changes its reply idea, so two sessions that took
 * them in different orders would block each other.
 */
async function dropUnwritten(tx: Queryable, which: SQL | undefined): Promise<string[]> {
  const unwritten = and(which, isNull(replyIdeas.text));
  await releaseHeld(tx, inArray(creditEntries.id, tx.select({ id: replyIdeas.chargeId }).from(replyIdeas).where(unwritten)));
  const dropped = await tx.delete(replyIdeas).where(unwritten).returning({ findId: replyIdeas.findId });
  return dropped.map(({ findId }) => findId);
}

/** The start of a reply idea that was lost by now. */
const lostStart = (now: Date) => new Date(now.getTime() - REPLY_LOST_MS);

/**
 * Drops the reply ideas whose server stopped while it wrote them and gives back every credit held for one, also when
 * its find, and the reply idea with it, was deleted since. The worker runs it.
 */
export async function dropLostReplies(db: Database, logger: Logger, now: Date): Promise<void> {
  const lost = lostStart(now);
  const { findIds, workspaceIds } = await db.transaction(async tx => {
    // The holds go first, for a reply that is being stored settles its hold before it is written.
    const workspaceIds = await releaseHeld(tx, lte(creditEntries.createdAt, lost));
    return { workspaceIds, findIds: await dropUnwritten(tx, lte(replyIdeas.startedAt, lost)) };
  });
  if (findIds.length + workspaceIds.length > 0) logger.warn({ findIds, workspaceIds }, 'Reply ideas were lost while they were written; their credits are given back');
  else logger.debug('No reply ideas were lost');
}

/** A find's reply idea, or why there is none: it is being written by an earlier ask, or the find, key or credits are not there, or Claude would not write one. */
export type ReplyIdea = { text: string } | 'writing' | 'missing' | 'no-key' | 'no-credits' | 'declined';

/** The find a reply idea is for, in the workspace that asks. */
interface Ask {
  workspaceId: string;
  findId: string;
}
const scoreOf = ({ workspaceId, findId }: Ask) => and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, findId));
const replyOf = ({ workspaceId, findId }: Ask) => and(eq(replyIdeas.workspaceId, workspaceId), eq(replyIdeas.findId, findId));

/** What a reply to the find is written from, or null when the workspace has no such find. */
async function findAsked(db: Queryable, ask: Ask) {
  const [find] = await db
    .select({ title: finds.title, type: findScores.type, summary: findScores.summary, location: findScores.location, budget: findScores.budget, offer: searches.offer })
    .from(findScores)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, findScores.workspaceId), eq(workspaceFinds.findId, findScores.findId)))
    .innerJoin(finds, eq(finds.id, findScores.findId))
    .leftJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(scoreOf(ask));
  return find ?? null;
}

/** The find's reply idea when it was written before, or null. */
async function writtenReply(db: Queryable, ask: Ask): Promise<{ text: string } | null> {
  const [idea] = await db.select({ text: replyIdeas.text }).from(replyIdeas).where(replyOf(ask));
  return idea?.text ? { text: idea.text } : null;
}

function missing(logger: Logger, ask: Ask): 'missing' {
  logger.debug(ask, 'No reply idea: the workspace has no such find');
  return 'missing';
}

/** Holds a reply idea's credit and returns the hold's id, or null when the workspace has too few. */
async function holdCredit(tx: Queryable, logger: Logger, ask: Ask, now: Date): Promise<string | null> {
  const { workspaceId } = ask;
  const balance = await creditBalance(tx, workspaceId);
  if (balance < REPLY_CREDITS) {
    logger.info({ ...ask, balance }, 'No reply idea: not enough credits');
    return null;
  }
  return single(await tx.insert(creditEntries).values({ workspaceId, amount: -REPLY_CREDITS, reason: REPLY_HOLD_REASON, createdAt: now }).returning({ id: creditEntries.id })).id;
}

/** A reply idea this ask writes, and the credit held for it, if it takes one. */
interface Begun {
  chargeId: string | null;
  startedAt: Date;
}

/** Records that this ask writes the reply idea and holds its credit, or tells why it does not write one. */
async function beginReply(tx: Queryable, { logger, clock }: AssistantContext, ask: Ask, source: KeySource): Promise<ReplyIdea | Begun> {
  // Two asks at once, or an ask and a run, wait for each other here, so they never spend the same credit.
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, ask.workspaceId)).for('no key update');
  // Read once its turn has come, since a reply counts as lost by how long ago it started.
  const startedAt = clock();
  const [kept] = await tx.select({ findId: findScores.findId }).from(findScores).where(scoreOf(ask)).for('key share');
  if (!kept) return missing(logger, ask);
  const lost = await dropUnwritten(tx, and(replyOf(ask), lte(replyIdeas.startedAt, lostStart(startedAt))));
  if (lost.length > 0) logger.warn(ask, 'Reply idea was lost while it was written; it is written again');
  const [earlier] = await tx.select({ text: replyIdeas.text }).from(replyIdeas).where(replyOf(ask));
  if (earlier) {
    logger.debug({ ...ask, written: earlier.text !== null }, 'Reply idea not started: an earlier ask came first');
    return earlier.text === null ? 'writing' : { text: earlier.text };
  }
  const chargeId = source === 'app' ? await holdCredit(tx, logger, ask, startedAt) : null;
  if (source === 'app' && chargeId === null) return 'no-credits';
  await tx.insert(replyIdeas).values({ ...ask, startedAt, chargeId });
  return { chargeId, startedAt };
}

/** The reply idea while this ask still writes it: a later ask may have dropped it as lost and started its own. */
const stillWriting = (ask: Ask, { startedAt }: Begun) => and(replyOf(ask), eq(replyIdeas.startedAt, startedAt), isNull(replyIdeas.text));

/** Stores a written reply idea and charges the credit held for it. */
async function keepReply({ db, logger, clock }: AssistantContext, ask: Ask, begun: Begun, text: string): Promise<void> {
  const kept = await db.transaction(async tx => {
    if (begun.chargeId !== null) await tx.update(creditEntries).set({ reason: REPLY_REASON }).where(eq(creditEntries.id, begun.chargeId));
    return tx.update(replyIdeas).set({ text, writtenAt: clock() }).where(stillWriting(ask, begun)).returning({ findId: replyIdeas.findId });
  });
  if (kept.length === 0) logger.warn(ask, 'Reply idea not kept: its find was deleted, or a later ask took it over');
  else logger.debug(ask, 'Reply idea written');
}

/** Drops a reply idea that was not written and gives its credit back. Throws, after logging, when that fails too. */
async function dropReply({ db, logger }: AssistantContext, ask: Ask, begun: Begun, err: unknown): Promise<void> {
  const { chargeId } = begun;
  try {
    await db.transaction(async tx => {
      // By its own id, since the row is gone when its find was deleted meanwhile.
      if (chargeId !== null) await releaseHeld(tx, eq(creditEntries.id, chargeId));
      await tx.delete(replyIdeas).where(stillWriting(ask, begun));
    });
  } catch (cause) {
    logger.error({ ...ask, chargeId, err: cause }, 'Reply idea’s credit not given back; the worker gives it back');
    throw new AggregateError([err, cause], 'The reply idea was not written and its credit was not given back');
  }
}

/** Has Claude write a reply idea that was begun, and keeps it. When Claude writes none, it is dropped and its credit given back. */
async function writeBegun(context: AssistantContext, ask: Ask, begun: Begun, write: (signal: AbortSignal) => Promise<string>): Promise<{ text: string } | 'declined'> {
  try {
    const text = await inTime(context, write);
    await keepReply(context, ask, begun, text);
    return { text };
  } catch (err) {
    context.logger.warn({ ...ask, err }, 'Reply idea not written');
    await dropReply(context, ask, begun, err);
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}

/**
 * The reply idea of a workspace's find, written on the first ask and kept, so later asks cost nothing. On the app's
 * keys it takes one credit, held in the transaction that records it, before Claude is called, charged with the text,
 * and given back when Claude writes none or its server stops first. Throws, after logging, when Claude is busy, down or turns down the
 * key, and when the workspace's own key cannot be read.
 */
export async function replyIdea(context: AssistantContext, workspaceId: string, findId: string): Promise<ReplyIdea> {
  const { db, logger } = context;
  if (context.timeoutMs >= REPLY_LOST_MS) throw new RangeError(`A reply idea may not wait ${context.timeoutMs} ms: it counts as lost after ${REPLY_LOST_MS} ms`);
  const ask: Ask = { workspaceId, findId };
  const find = await findAsked(db, ask);
  if (find === null) return missing(logger, ask);
  const written = await writtenReply(db, ask);
  if (written !== null) return written;
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return 'no-key';
  const business = await businessOf(db, logger, workspaceId);
  const begun = await db.transaction(tx => beginReply(tx, context, ask, claude.source));
  if (typeof begun === 'string' || 'text' in begun) return begun;
  return writeBegun(context, ask, begun, signal => writeReply(claude.client, logger, signal, find.offer, business, find));
}
