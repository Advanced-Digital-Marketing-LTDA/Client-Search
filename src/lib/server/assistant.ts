import type Anthropic from '@anthropic-ai/sdk';
import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { claudeClient, ClaudeDeclined } from './ai/claude.js';
import { draftSearch, type Draft } from './ai/draft.js';
import { writeReply } from './ai/reply.js';
import type { Database } from './db/client.js';
import { single } from './db/rows.js';
import { creditEntries, finds, findScores, replyIdeas, searches, workspaceFinds, workspaces } from './db/schema.js';
import { resolveProviderKey, type KeySettings } from './providers/keys.js';
import type { KeySource } from './providers/registry.js';
import { creditBalance } from './runner/runs.js';

/** The credits a reply idea takes on the app's keys. */
export const REPLY_CREDITS = 1;
/** The reason of a reply idea's charge. */
export const REPLY_REASON = 'reply idea';
/** How long Claude may take to answer someone who waits for it. */
export const ASSISTANT_TIMEOUT_MS = 60_000;
/** How long after it was started a reply idea with no text was lost with its server, and is written again. It is past any answer. */
export const REPLY_LOST_MS = 2 * ASSISTANT_TIMEOUT_MS;

export interface AssistantContext {
  db: Database;
  logger: Logger;
  keys: KeySettings;
  /** Where Claude is called. */
  claude: string;
  signal: AbortSignal;
  now: Date;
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

const timed = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(ASSISTANT_TIMEOUT_MS)]);

/** Drafts a search's buyer phrases and exclusions from its offer, on the key the workspace's plan uses. It takes no credits. */
export async function draftFor(context: AssistantContext, workspaceId: string, offer: string): Promise<Draft | 'no-key' | 'declined'> {
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return 'no-key';
  try {
    return await draftSearch(claude.client, context.logger, timed(context.signal), offer);
  } catch (err) {
    context.logger.warn({ workspaceId, err }, 'Search not drafted');
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}

/** A find's reply idea, or why there is none: it is being written by an earlier ask, or the find, key or credits are not there, or Claude would not write one. */
export type ReplyIdea = { text: string } | 'writing' | 'missing' | 'no-key' | 'no-credits' | 'declined';

/**
 * The reply idea of a workspace's find, written on the first ask and kept, so later asks cost nothing. On the app's
 * keys it takes one credit, charged in the transaction that records it, before Claude is called, and given back when
 * Claude writes none. One lost with its server is written again on a later ask, on the same charge. Throws, after
 * logging, when Claude is busy, down or turns down the key.
 */
export async function replyIdea(context: AssistantContext, workspaceId: string, findId: string): Promise<ReplyIdea> {
  const { db, logger, keys, now } = context;
  const [find] = await db
    .select({ title: finds.title, type: findScores.type, summary: findScores.summary, location: findScores.location, budget: findScores.budget, offer: searches.offer })
    .from(findScores)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, findScores.workspaceId), eq(workspaceFinds.findId, findScores.findId)))
    .innerJoin(finds, eq(finds.id, findScores.findId))
    .leftJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, findId)));
  if (!find) {
    logger.debug({ workspaceId, findId }, 'No reply idea: the workspace has no such find');
    return 'missing';
  }
  const mine = and(eq(replyIdeas.workspaceId, workspaceId), eq(replyIdeas.findId, findId));
  const [written] = await db.select({ text: replyIdeas.text }).from(replyIdeas).where(mine);
  if (written?.text) return { text: written.text };
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return 'no-key';

  const begun = await db.transaction(async (tx): Promise<ReplyIdea | 'begun'> => {
    // Two asks at once, or an ask and a run, wait for each other here, so they never spend the same credit.
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('no key update');
    const [earlier] = await tx.select({ text: replyIdeas.text, startedAt: replyIdeas.startedAt }).from(replyIdeas).where(mine);
    if (earlier?.text) return { text: earlier.text };
    if (earlier) {
      if (now.getTime() - earlier.startedAt.getTime() < REPLY_LOST_MS) return 'writing';
      await tx.update(replyIdeas).set({ startedAt: now }).where(mine);
      logger.warn({ workspaceId, findId, startedAt: earlier.startedAt }, 'Reply idea was lost while it was written; it is written again');
      return 'begun';
    }
    let chargeId: string | null = null;
    if (keys.mode === 'hosted' && claude.source === 'app') {
      const balance = await creditBalance(tx, workspaceId);
      if (balance < REPLY_CREDITS) {
        logger.info({ workspaceId, findId, balance }, 'No reply idea: not enough credits');
        return 'no-credits';
      }
      chargeId = single(await tx.insert(creditEntries).values({ workspaceId, amount: -REPLY_CREDITS, reason: REPLY_REASON, createdAt: now }).returning({ id: creditEntries.id })).id;
    }
    await tx.insert(replyIdeas).values({ workspaceId, findId, startedAt: now, chargeId });
    return 'begun';
  });
  if (begun !== 'begun') return begun;

  const attempt = and(mine, eq(replyIdeas.startedAt, now), isNull(replyIdeas.text));
  try {
    const text = await writeReply(claude.client, logger, timed(context.signal), find.offer, find);
    const kept = await db.update(replyIdeas).set({ text, writtenAt: now }).where(attempt).returning({ findId: replyIdeas.findId });
    if (kept.length === 0) logger.warn({ workspaceId, findId }, 'Reply idea not kept: its find was deleted, or a later ask took it over');
    else logger.debug({ workspaceId, findId }, 'Reply idea written');
    return { text };
  } catch (err) {
    logger.warn({ workspaceId, findId, err }, 'Reply idea not written');
    const released = await db.transaction(async tx => {
      const [dropped] = await tx.delete(replyIdeas).where(attempt).returning({ chargeId: replyIdeas.chargeId });
      if (!dropped?.chargeId) return 0;
      return (await tx.delete(creditEntries).where(eq(creditEntries.id, dropped.chargeId)).returning({ id: creditEntries.id })).length;
    });
    logger.debug({ workspaceId, findId, released }, 'Reply idea given up');
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}
