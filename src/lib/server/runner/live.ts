import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { queries, searches, searchQueries, streamCursors } from '../db/schema.js';
import type { KeySettings } from '../providers/keys.js';
import { blueskyFind, JetstreamStopped, listenToJetstream, type BlueskyPost } from '../sources/jetstream.js';
import { LIVE_SOURCE } from './plan.js';
import { deliver, recipientsOf } from './runs.js';

/** The name Bluesky's cursor is kept under in `stream_cursors`. */
export const BLUESKY_STREAM = 'bluesky';

/** How the live listener runs: where the stream is, and how often it reconnects, reloads and saves its place. */
export interface LiveSettings {
  endpoint: string;
  mode: KeySettings['mode'];
  /** The wait before reconnecting a closed stream, and how long it may stay silent; see `listenToJetstream`. */
  retry: { firstMs: number; maxMs: number };
  idleMs: number;
  /** The wait before listening again after the listener stopped on a failure. */
  restartMs: number;
  /** How many failures in a row on the same event the listener takes before it gives up and fails. */
  giveUpAfter: number;
  /** How often the searches matched against the stream are read again, so new and paused ones count. */
  reloadMs: number;
  /** How often the place in the stream is saved while posts come. */
  saveMs: number;
}

/** The live settings the worker uses. */
export const LIVE_SETTINGS: Omit<LiveSettings, 'endpoint' | 'mode'> = { retry: { firstMs: 1_000, maxMs: 60_000 }, idleMs: 60_000, restartMs: 30_000, giveUpAfter: 5, reloadMs: 60_000, saveMs: 5_000 };

type Query = typeof queries.$inferSelect;

/** The Bluesky queries at least one search that is not paused runs. */
async function liveQueries(db: Database): Promise<Query[]> {
  return db
    .select()
    .from(queries)
    .where(
      and(
        eq(queries.provider, LIVE_SOURCE),
        sql`exists (select 1 from ${searchQueries} inner join ${searches} on ${searches.id} = ${searchQueries.searchId} where ${searchQueries.queryId} = ${queries.id} and ${isNull(searches.pausedAt)})`
      )
    );
}

/** Where the stream was left, or null to start from the live tail. */
async function savedCursor(db: Database): Promise<number | null> {
  const [row] = await db.select({ cursor: streamCursors.cursor }).from(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
  return row?.cursor ?? null;
}

async function saveCursor(db: Database, cursor: number, now: Date): Promise<void> {
  await db
    .insert(streamCursors)
    .values({ stream: BLUESKY_STREAM, cursor, updatedAt: now })
    .onConflictDoUpdate({ target: streamCursors.stream, set: { cursor, updatedAt: now } });
}

async function savePlace(db: Database, logger: Logger, cursor: number, now: Date): Promise<void> {
  await saveCursor(db, cursor, now);
  logger.debug({ cursor }, 'Bluesky place saved');
}

/** Resolves after `ms`, or as soon as the signal stops the listener. */
const waitFor = (ms: number, signal: AbortSignal) => {
  const either = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return new Promise<void>(resolve => either.addEventListener('abort', () => resolve(), { once: true }));
};

/**
 * Reads Bluesky's live stream until the signal stops it, and gives each new post to every workspace with a search
 * that is not paused whose phrase it matches, as a find that costs no credits. Starts from the place saved when the
 * worker last stopped, and saves its place every `saveMs` and when it stops. When the listener stops on a failure,
 * such as a find it could not store, the failure is logged and it listens again from the last post it handled after
 * `restartMs`; after `giveUpAfter` failures in a row on the same event, it throws the last one. Searches are read again
 * every `reloadMs`.
 */
export async function listenToBluesky(db: Database, logger: Logger, settings: LiveSettings, signal: AbortSignal, clock: () => Date): Promise<void> {
  let cursor = await savedCursor(db);
  let savedAt = clock();
  let loaded: { queries: Query[]; at: Date } | null = null;
  logger.info({ cursor }, 'Bluesky listener starting');
  const matching = async () => {
    const now = clock();
    if (loaded === null || now.getTime() - loaded.at.getTime() >= settings.reloadMs) {
      loaded = { queries: await liveQueries(db), at: now };
      logger.debug({ queries: loaded.queries.length }, 'Bluesky searches loaded');
    }
    return loaded.queries;
  };
  const onPost = async (post: BlueskyPost) => {
    const now = clock();
    for (const query of await matching()) {
      const find = blueskyFind(post, query);
      if (find === null) continue;
      await db.transaction(async tx => {
        const recipients = await recipientsOf(tx, logger, settings.mode, query, null);
        const { stored, given, expired } = await deliver(tx, [{ url: find.url, title: find.title, published: find.published, site: LIVE_SOURCE }], recipients, now);
        logger.debug({ queryId: query.id, uri: post.uri, recipients: recipients.length, stored, given, expired }, 'Bluesky post found');
      });
    }
    cursor = post.seq;
    if (now.getTime() - savedAt.getTime() >= settings.saveMs) {
      await savePlace(db, logger, post.seq, now);
      savedAt = now;
    }
  };
  let stuck: { cursor: number | null; failures: number } | null = null;
  while (!signal.aborted) {
    try {
      await listenToJetstream({ endpoint: settings.endpoint, logger, signal, cursor, onPost, retry: settings.retry, idleMs: settings.idleMs });
    } catch (err) {
      if (!(err instanceof JetstreamStopped)) throw err;
      cursor = err.cursor ?? cursor;
      stuck = stuck !== null && stuck.cursor === cursor ? { cursor, failures: stuck.failures + 1 } : { cursor, failures: 1 };
      if (stuck.failures >= settings.giveUpAfter) {
        logger.error({ err, cursor, failures: stuck.failures }, 'Bluesky listener gave up: it failed on the same event again and again');
        throw err;
      }
      logger.error({ err, cursor, restartMs: settings.restartMs }, 'Bluesky listener stopped on a failure; it listens again after a wait');
      await waitFor(settings.restartMs, signal);
    }
  }
  if (cursor !== null) await savePlace(db, logger, cursor, clock());
  logger.info({ cursor }, 'Bluesky listener stopped');
}
