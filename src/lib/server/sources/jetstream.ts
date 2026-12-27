import type { Logger } from 'pino';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { matchOf, type SourceFind, type ValidSourceQuery } from './source.js';

const COMMIT = 'network.bsky.jetstream.subscribeEvents#commit';
const POSTS = 'app.bsky.feed.post';
/** Close codes this listener sends: a stop, a silent stream, and a failure. */
const STOPPED = 1000;
const QUIET = 4000;
const FAILED = 4001;
/** Events in a row that cannot be read before the stream is taken as one this listener does not understand. */
export const MAX_UNREADABLE = 100;
/** Events that wait to be handled before the stream is held back, until all of them are. */
export const MAX_PENDING = 1000;

/** How a connection is opened. A stream that does not answer a close is dropped after `closeTimeout`, well within the time a deploy gives the worker to stop. */
const CONNECTION = { perMessageDeflate: true, closeTimeout: 5_000 };

const envelope = z.object({ $type: z.literal('message'), payload: z.looseObject({ $type: z.string(), seq: z.number().int().nonnegative() }) });
const commit = z.object({
  did: z.string().regex(/^did:[a-z]+:[\w.:%-]+$/),
  time: z.iso.datetime({ offset: true }).transform(text => new Date(text)),
  operation: z.string(),
  collection: z.string(),
  rkey: z.string().regex(/^[\w.~:-]{1,512}$/),
  record: z.unknown().optional()
});
const post = z.object({ text: z.string() });

/** A new public Bluesky post from the stream. */
export interface BlueskyPost {
  /** The post's at:// URI, which names it across reconnects. */
  uri: string;
  url: string;
  text: string;
  /** When Jetstream saw it, from the stream rather than the post's own claim. */
  published: Date;
  /** The event's place in the stream, to resume from. */
  seq: number;
}

export interface JetstreamOptions {
  endpoint: string;
  logger: Logger;
  signal: AbortSignal;
  /** The event to resume from, which is sent again, or null for the live tail. */
  cursor: number | null;
  /** Called for each new post, one at a time and in order. A post may come twice across a reconnect. */
  onPost: (post: BlueskyPost) => Promise<void>;
  /** The wait before reconnecting: `firstMs`, doubling while connections bring nothing, up to `maxMs`. */
  retry: { firstMs: number; maxMs: number };
  /** How long the stream may stay silent before the connection is taken as dead, and how long one event may take to be handled before the listener stops. */
  idleMs: number;
}

interface Closed {
  received: boolean;
  code: number;
  reason: string;
}

/** The post as a find when it holds every word of the buyer phrase and none of the phrases to leave out, or null. */
export function blueskyFind(found: BlueskyPost, query: Pick<ValidSourceQuery, 'text' | 'exclusions'>): SourceFind | null {
  if (matchOf(found.text, query) !== 'matched') return null;
  return { url: found.url, title: null, snippet: found.text, published: { at: found.published, precision: 'time' }, source: 'bluesky' };
}

/** Resolves after `ms`, or as soon as the signal stops the listener; at once when it already has. */
export async function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const either = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  await new Promise<void>(resolve => either.addEventListener('abort', () => resolve()));
}

function socketOf(endpoint: string, cursor: number | null): WebSocket {
  const url = new URL(endpoint);
  url.searchParams.set('collections', POSTS);
  url.searchParams.set('kinds', 'commit');
  if (cursor !== null) url.searchParams.set('cursor', String(cursor));
  return new WebSocket(url, ['xrpc.v1.json'], CONNECTION);
}

/** Closes a connection. One that is held back is read again first, since its answer to the close comes after what still waits. */
function close(socket: WebSocket, code: number, reason: string): void {
  if (socket.isPaused) socket.resume();
  socket.close(code, reason);
}

/** Thrown when the listener stops on a failure. `cursor` is the last event it handled, to start again from. */
export class JetstreamStopped extends Error {
  constructor(
    readonly cursor: number | null,
    options: ErrorOptions
  ) {
    super('Bluesky stream failed', options);
  }
}

/**
 * Listens to Bluesky's Jetstream for new posts until the signal stops it, and hands each to `onPost`. A closed or
 * silent connection is logged and opened again from the last event handled, after a wait that grows while connections
 * bring nothing readable. After a reconnect Jetstream sends everything missed at once, far faster than live, so while
 * MAX_PENDING events wait to be handled the stream is held back rather than read. Throws a JetstreamStopped, after
 * logging, when `onPost` fails or takes longer than `idleMs`, or when the stream sends MAX_UNREADABLE events in a row
 * that cannot be read. A stop waits for the post handler that is running; a failure does not, so `onPost` must be safe
 * to run twice for one post, even at the same time.
 */
export async function listenToJetstream(options: JetstreamOptions): Promise<void> {
  const { logger, signal, retry } = options;
  let cursor = options.cursor;
  if (signal.aborted) {
    logger.debug({ source: 'bluesky', cursor }, 'Bluesky stream stopped');
    return;
  }
  let socket = socketOf(options.endpoint, cursor);
  signal.addEventListener('abort', () => close(socket, STOPPED, 'stopped'));
  let quietStreak = 0;
  for (;;) {
    let closed: Closed;
    try {
      closed = await connection(options, socket, cursor, seq => (cursor = seq));
    } catch (err) {
      logger.error({ source: 'bluesky', cursor, err }, 'Bluesky stream failed');
      throw new JetstreamStopped(cursor, { cause: err });
    }
    if (signal.aborted) break;
    quietStreak = closed.received ? 1 : quietStreak + 1;
    const retryInMs = Math.min(retry.firstMs * 2 ** (quietStreak - 1), retry.maxMs);
    logger.warn({ source: 'bluesky', code: closed.code, reason: closed.reason, cursor, retryInMs }, 'Bluesky stream closed');
    await waitFor(retryInMs, signal);
    if (signal.aborted) break;
    socket = socketOf(options.endpoint, cursor);
  }
  logger.debug({ source: 'bluesky', cursor }, 'Bluesky stream stopped');
}

function connection(options: JetstreamOptions, socket: WebSocket, cursor: number | null, advance: (seq: number) => void): Promise<Closed> {
  const { logger } = options;
  return new Promise((resolve, reject) => {
    let received = false;
    let unreadable = 0;
    /** Events that came and are not handled yet, the one being handled included. */
    let unhandled = 0;
    let failure: { err: unknown } | null = null;
    let work = Promise.resolve();
    const fail = (err: unknown) => {
      failure ??= { err };
      if (socket.readyState === WebSocket.CLOSED) reject(failure.err);
      else close(socket, FAILED, 'failed');
    };
    // Started before the socket opens, so a connection that never opens is given up on too.
    const idle = setTimeout(() => {
      if (options.signal.aborted || failure !== null) return;
      if (unhandled > 0) {
        fail(new Error(`No Bluesky event was handled in ${options.idleMs} ms`));
        return;
      }
      logger.warn({ source: 'bluesky', idleMs: options.idleMs }, 'Bluesky stream went quiet');
      close(socket, QUIET, 'quiet');
    }, options.idleMs);
    socket.addEventListener('open', () => logger.debug({ source: 'bluesky', cursor }, 'Bluesky stream opened'));
    // A close always follows, and is what the listener acts on.
    socket.addEventListener('error', ({ error }) => {
      if (!options.signal.aborted) logger.warn({ source: 'bluesky', cursor, err: error }, 'Bluesky connection failed');
    });
    const handleNext = async (data: unknown) => {
      if (failure !== null) return;
      try {
        const readable = await handle(options, data, advance);
        received ||= readable;
        unreadable = readable ? 0 : unreadable + 1;
        if (unreadable === MAX_UNREADABLE) fail(new Error(`Bluesky sent ${MAX_UNREADABLE} events in a row that could not be read`));
      } catch (err) {
        fail(err);
      }
      idle.refresh();
      unhandled -= 1;
      if (unhandled === 0 && socket.isPaused) socket.resume();
    };
    socket.addEventListener('message', event => {
      // What still arrives once the connection is closing is sent again to the next one.
      if (socket.readyState !== WebSocket.OPEN) return;
      // While others wait, only one that is handled counts, so a handler that hangs is found however many come.
      if (unhandled === 0) idle.refresh();
      unhandled += 1;
      if (unhandled >= MAX_PENDING && !socket.isPaused) {
        logger.debug({ source: 'bluesky', unhandled }, 'Bluesky stream held back');
        socket.pause();
      }
      work = work.then(() => handleNext(event.data));
    });
    socket.addEventListener('close', event => {
      // A failure ends the connection at once, even with a post handler still running; a plain close lets the posts
      // already received be handled first, so the cursor covers them.
      if (failure !== null) {
        clearTimeout(idle);
        reject(failure.err);
        return;
      }
      void work.then(() => {
        clearTimeout(idle);
        if (failure === null) resolve({ received, code: event.code, reason: event.reason });
        else reject(failure.err);
      });
    });
  });
}

const leftOut = (logger: Logger, reason: string, seq: number | null) => {
  logger.warn({ source: 'bluesky', reason, seq }, 'Bluesky event left out');
  return false;
};

/** Handles one frame; false when it could not be read and was left out, logged. */
async function handle(options: JetstreamOptions, data: unknown, advance: (seq: number) => void): Promise<boolean> {
  const { logger } = options;
  if (typeof data !== 'string') return leftOut(logger, 'not text', null);
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch (err) {
    logger.warn({ source: 'bluesky', reason: 'not JSON', err }, 'Bluesky event left out');
    return false;
  }
  const message = envelope.safeParse(body);
  if (!message.success) return leftOut(logger, 'not a Jetstream message', null);
  const { payload } = message.data;
  const readable = payload.$type !== COMMIT || (await handleCommit(options, payload));
  // An event left out is still passed, so a reconnect does not bring it back.
  advance(payload.seq);
  return readable;
}

async function handleCommit({ logger, onPost }: JetstreamOptions, payload: { seq: number }): Promise<boolean> {
  const event = commit.safeParse(payload);
  if (!event.success) return leftOut(logger, 'not a commit', payload.seq);
  const { did, rkey, time, operation, collection, record } = event.data;
  if (operation !== 'create' || collection !== POSTS) return true;
  const parsed = post.safeParse(record);
  if (!parsed.success) return leftOut(logger, 'not a post', payload.seq);
  const url = new URL('https://bsky.app');
  url.pathname = `/profile/${did}/post/${rkey}`;
  await onPost({ uri: `at://${did}/${POSTS}/${rkey}`, url: url.toString(), text: parsed.data.text, published: time, seq: payload.seq });
  return true;
}
