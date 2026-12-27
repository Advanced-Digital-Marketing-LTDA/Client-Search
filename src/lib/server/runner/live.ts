import { EventEmitter, once } from 'node:events';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { queries, searches, searchQueries, streamCursors } from '../db/schema.js';
import type { KeySettings } from '../providers/keys.js';
import { ClaudeKeyRefused, ClaudeModelRefused, ClaudeUnavailable } from '../ai/claude.js';
import { blueskyFind, JetstreamStopped, listenToJetstream, waitFor, type BlueskyPost } from '../sources/jetstream.js';
import { LIVE_SOURCE } from './plan.js';
import { deliver, recipientsOf } from './runs.js';
import { scoreFound, SCORING_AT_ONCE, type FoundPost, type Scored } from './scoring.js';

/** The name Bluesky's cursor is kept under in `stream_cursors`. */
export const BLUESKY_STREAM = 'bluesky';

/** How the live listener runs: where the stream is, and how often it reconnects, reloads and saves its place. */
export interface LiveSettings {
  endpoint: string;
  keys: KeySettings;
  /** Where Claude, which scores the finds, is called. */
  claude: string;
  /** The wait before reconnecting a closed stream, and how long it may stay silent or one post may take to be read; see `listenToJetstream`. */
  retry: { firstMs: number; maxMs: number };
  idleMs: number;
  /** The wait before listening again after the stream failed, and before a post is tried again. */
  restartMs: number;
  /** How many failures in a row at the same place the listener takes before it gives up, or leaves the post out. */
  giveUpAfter: number;
  /** The most posts that wait to be scored; while there are as many, no more are read. */
  mostWaiting: number;
  /** How often the searches matched against the stream are read again, so new and paused ones count. */
  reloadMs: number;
  /** How often the place in the stream is saved while posts come. */
  saveMs: number;
}

/** The live settings the worker uses. */
export const LIVE_SETTINGS: Omit<LiveSettings, 'endpoint' | 'keys' | 'claude'> = { retry: { firstMs: 1_000, maxMs: 60_000 }, idleMs: 60_000, restartMs: 30_000, giveUpAfter: 5, mostWaiting: 10_000, reloadMs: 60_000, saveMs: 5_000 };

type Query = typeof queries.$inferSelect;

/** The Bluesky queries at least one search that is not paused runs. */
function liveQueries(db: Database): Promise<Query[]> {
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

/** The workspaces a post still waits for, and why. */
type Unscored = Pick<Scored, 'limited' | 'tooSlow'>;

/** A post that holds a search's phrase, waiting to be scored and given out. It is kept in memory only. */
interface Match {
  query: Query;
  post: BlueskyPost;
  found: FoundPost;
  /** How often it was given out while Claude limited the own key of a workspace it is for, and whether it waits before it is tried again. */
  tries: number;
  resting: boolean;
}

/** How often in a row the stream failed at the same place. */
interface Stuck {
  cursor: number | null;
  failures: number;
}

const failedAgain = (before: Stuck | null, cursor: number | null): Stuck => ({ cursor, failures: before !== null && before.cursor === cursor ? before.failures + 1 : 1 });

/**
 * Reads Bluesky's live stream until the signal stops it, and gives each new post to every workspace with a search
 * that is not paused whose phrase it matches, scored by Claude, as a find that costs no credits. Reading and scoring
 * run side by side, so a slow answer never holds up the stream. Its place in the stream, saved every `saveMs` while
 * posts come and when it stops, never passes a post still waiting to be given out, so a restart reads that one again.
 *
 * When the stream or the reading of a post fails, the failure is logged and it listens again from the last post it
 * read after `restartMs`; `giveUpAfter` failures in a row at the same place fail the listener. A post it cannot give
 * out is tried again as often, then logged and left out, so it never holds up the rest: its place is saved past that
 * post first, and the listener fails when the database does not take that either. A post is never left out because
 * Claude is down, or limits or turns down the app's key: it waits, with those after it, until Claude answers. While Claude
 * limits a workspace's own key, the others get their posts and only that workspace waits: a post is tried again for it
 * every `restartMs`, and left out for it, logged, after `giveUpAfter` tries. Searches are read again every `reloadMs`.
 */
export async function listenToBluesky(db: Database, logger: Logger, settings: LiveSettings, signal: AbortSignal, clock: () => Date): Promise<void> {
  const waiting: Match[] = [];
  /** Tells of a post that came to wait (`match`) and of one that left (`room`); a stop tells of both. */
  const changed = new EventEmitter();
  const halt = new AbortController();
  const stop = AbortSignal.any([signal, halt.signal]);
  stop.addEventListener('abort', () => {
    changed.emit('match');
    changed.emit('room');
  });
  /** The last post read. */
  let read = await savedCursor(db);
  /** Where to read from again: the oldest post still waiting, which the stream sends again, or else the last one read. */
  const place = () => waiting[0]?.post.seq ?? read;
  logger.info({ cursor: read }, 'Bluesky listener starting');

  let savedAt = clock();
  let loaded: { queries: Query[]; at: Date } | null = null;
  const matching = async () => {
    const now = clock();
    if (loaded === null || now.getTime() - loaded.at.getTime() >= settings.reloadMs) {
      loaded = { queries: await liveQueries(db), at: now };
      logger.debug({ queries: loaded.queries.length }, 'Bluesky searches loaded');
    }
    return loaded.queries;
  };
  let queued: number | null = null;
  let reading: number | null = null;
  /** The post being read, which may still wait for room once the connection that brought it has failed. */
  let taking: { seq: number; done: Promise<void> } | null = null;
  // A new connection sends again every post from its cursor on, and none of them may wait twice.
  const onPost = async (post: BlueskyPost) => {
    if (queued !== null && post.seq <= queued) return;
    if (taking?.seq !== post.seq) taking = { seq: post.seq, done: take(post).finally(() => (taking = null)) };
    await taking.done;
  };
  const take = async (post: BlueskyPost) => {
    reading = post.seq;
    for (const query of await matching()) {
      const find = blueskyFind(post, query);
      if (find === null) continue;
      while (waiting.length >= settings.mostWaiting && !stop.aborted) await once(changed, 'room');
      const { url, title, snippet, published } = find;
      waiting.push({ query, post, found: { url, title, snippet, published, site: LIVE_SOURCE }, tries: 0, resting: false });
      changed.emit('match');
    }
    read = post.seq;
    queued = post.seq;
    const now = clock();
    if (now.getTime() - savedAt.getTime() < settings.saveMs) return;
    await savePlace(db, logger, place() ?? post.seq, now);
    savedAt = now;
  };

  /** Listens from the cursor until the listener is stopped, or returns how the stream failed. */
  const listen = async (cursor: number | null): Promise<JetstreamStopped | null> => {
    try {
      await listenToJetstream({ endpoint: settings.endpoint, logger, signal: stop, cursor, onPost, retry: settings.retry, idleMs: settings.idleMs });
      return null;
    } catch (err) {
      if (!(err instanceof JetstreamStopped)) throw err;
      return err;
    }
  };
  const readStream = async () => {
    let cursor = read;
    let stuck: Stuck | null = null;
    while (!stop.aborted) {
      const err = await listen(cursor);
      if (err === null) continue;
      // Before any post was read there is no place to go back to but the post it failed on, which Jetstream sends again.
      cursor = err.cursor ?? cursor ?? reading;
      // With no room for more posts the one being read is not handled in time, which is not the stream's fault.
      stuck = waiting.length >= settings.mostWaiting ? null : failedAgain(stuck, cursor);
      if (stuck !== null && stuck.failures >= settings.giveUpAfter) {
        logger.error({ err, cursor, failures: stuck.failures }, 'Bluesky listener gave up: its stream failed again and again');
        throw err;
      }
      logger.error({ err, cursor, waiting: waiting.length, restartMs: settings.restartMs }, 'Bluesky listener stopped on a failure; it listens again after a wait');
      await waitFor(settings.restartMs, stop);
    }
  };

  /** Scores and gives out posts of one query, and returns the workspaces that go without for now, since Claude limits their own key or is too slow for them. */
  const give = async (matches: readonly Match[]): Promise<Unscored> => {
    const { query } = matches[0]!;
    const uris = matches.map(match => match.post.uri);
    const recipients = await recipientsOf(db, logger, settings.keys, query, null);
    if (recipients.length === 0) {
      logger.warn({ queryId: query.id, uris }, 'Bluesky posts dropped: no search on their query can take them');
      return { limited: [], tooSlow: [] };
    }
    const now = clock();
    const { stored, given, expired, limited, tooSlow } = await scoreFound(db, { logger, signal: stop, claude: settings.claude, now, startedAt: now, store: finds => db.transaction(tx => deliver(tx, logger, finds, clock())) }, matches.map(match => match.found), recipients);
    logger.debug({ queryId: query.id, uris, recipients: recipients.length, stored, given, expired, limited, tooSlow }, 'Bluesky posts given out');
    return { limited, tooSlow };
  };
  const leaveOut = async (match: Match, err: unknown, failures: number) => {
    const { seq, uri } = match.post;
    const next = waiting.find(each => each !== match)?.post.seq ?? read ?? seq;
    try {
      await savePlace(db, logger, next, clock());
    } catch (saveError) {
      logger.error({ err: saveError, seq, uri, failures }, 'Bluesky listener gave up: it could not save its place past a post it failed on');
      throw saveError;
    }
    logger.error({ err, seq, uri, failures }, 'Bluesky post left out: it failed again and again');
  };
  const finish = (matches: readonly Match[]) => {
    for (const match of matches) waiting.splice(waiting.indexOf(match), 1);
    changed.emit('room');
  };
  /** Has posts wait `restartMs`, behind the others, for the workspaces Claude limits or is too slow for, or leaves them out for those after `giveUpAfter` tries. */
  const rest = (matches: readonly Match[], unscored: Unscored) => {
    const uris = (of: readonly Match[]) => of.map(match => match.post.uri);
    for (const match of matches) match.tries += 1;
    const over = matches.filter(match => match.tries >= settings.giveUpAfter);
    if (over.length > 0) logger.error({ ...unscored, uris: uris(over), tries: settings.giveUpAfter }, 'Bluesky posts left out for the workspaces Claude limits or is too slow for');
    finish(over);
    const again = matches.filter(match => match.tries < settings.giveUpAfter);
    if (again.length === 0) return;
    logger.warn({ ...unscored, uris: uris(again), restartMs: settings.restartMs }, 'Bluesky posts wait for the workspaces Claude limits or is too slow for');
    for (const match of again) match.resting = true;
    // It never fails, and a stop ends it.
    void waitFor(settings.restartMs, stop).then(() => {
      for (const match of again) match.resting = false;
      changed.emit('match');
    });
  };
  /** Gives out a batch after `failures` in a row, and returns how many there are now: none once its posts, or the one at fault, are done with. */
  const giveBatch = async (batch: readonly Match[], failures: number): Promise<number> => {
    const first = batch[0]!;
    let unscored: Unscored;
    try {
      unscored = await give(batch);
    } catch (err) {
      if (stop.aborted) {
        logger.warn({ err, seq: first.post.seq }, 'Bluesky listener stopped while it gave out a post, which it reads again when it next starts');
        return failures;
      }
      const claudeAway = [ClaudeUnavailable, ClaudeKeyRefused, ClaudeModelRefused].some(kind => err instanceof kind);
      const inARow = claudeAway ? failures : failures + 1;
      if (inARow < settings.giveUpAfter) {
        logger.error({ err, seq: first.post.seq, waiting: waiting.length, failures: inARow, restartMs: settings.restartMs }, 'Bluesky post not given out; it is tried again after a wait');
        await waitFor(settings.restartMs, stop);
        return inARow;
      }
      await leaveOut(first, err, inARow);
      finish([first]);
      return 0;
    }
    if (unscored.limited.length + unscored.tooSlow.length > 0) rest(batch, unscored);
    else finish(batch);
    return 0;
  };
  const giveOut = async () => {
    let failures = 0;
    while (!stop.aborted) {
      const ready = waiting.filter(match => !match.resting);
      const [first] = ready;
      if (first === undefined) {
        await once(changed, 'match');
        continue;
      }
      // Once a batch fails, its posts go one at a time, so the one at fault is left out alone.
      const batch = failures > 0 ? [first] : ready.filter(match => match.query.id === first.query.id).slice(0, SCORING_AT_ONCE);
      failures = await giveBatch(batch, failures);
    }
  };

  const failures: unknown[] = [];
  const untilStopped = async (part: () => Promise<void>) => {
    try {
      await part();
    } catch (err) {
      // Logged where it happened; the other part stops too, and the first failure is thrown.
      failures.push(err);
      halt.abort();
    }
  };
  await Promise.all([untilStopped(readStream), untilStopped(giveOut)]);
  if (failures.length > 0) throw failures[0];
  const cursor = place();
  if (cursor !== null) await savePlace(db, logger, cursor, clock());
  logger.info({ cursor, waiting: waiting.length }, 'Bluesky listener stopped');
}
