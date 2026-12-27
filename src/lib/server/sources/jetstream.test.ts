import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { JETSTREAM_COMMIT as COMMIT, jetstreamPost as event, JETSTREAM_TIME as time, startJetstreamStandIn, type JetstreamStandIn, type StandInConnection } from '../testing/jetstream-stand-in.js';
import { blueskyFind, JetstreamStopped, listenToJetstream, MAX_PENDING, MAX_UNREADABLE, type BlueskyPost, type JetstreamOptions } from './jetstream.js';


let standIn: JetstreamStandIn;
beforeAll(async () => {
  standIn = await startJetstreamStandIn();
});
afterAll(() => standIn.close());

interface Listening {
  posts: BlueskyPost[];
  logs: CapturedLogs;
  stop: AbortController;
  done: Promise<void>;
}

function listen(overrides: Partial<JetstreamOptions> = {}): Listening {
  const posts: BlueskyPost[] = [];
  const logs = captureLogs();
  const stop = new AbortController();
  const done = listenToJetstream({
    endpoint: standIn.endpoint,
    logger: logs.logger,
    signal: stop.signal,
    cursor: null,
    onPost: async post => {
      posts.push(post);
    },
    retry: { firstMs: 10, maxMs: 40 },
    idleMs: 5_000,
    ...overrides
  });
  return { posts, logs, stop, done };
}

/** Listens with a handler that finishes no post until `release` is called. */
function listenHeld(): Listening & { release: () => void } {
  const gate = Promise.withResolvers<void>();
  const posts: BlueskyPost[] = [];
  const listening = listen({
    onPost: async post => {
      await gate.promise;
      posts.push(post);
    }
  });
  return { ...listening, posts, release: () => gate.resolve() };
}

/** A handler that never finishes. */
const hang = () => new Promise<void>(() => {});

/** The numbers of a stream's first posts. */
const upTo = (count: number) => Array.from({ length: count }, (_, at) => at + 1);
/** Long enough that a few thousand posts do not fit in the buffers between the two ends. */
const LONG = 'need a pool builder '.repeat(500);

/** Has the stream send posts numbered from 1, with a text of their own or the one given. */
function sendPosts(connection: StandInConnection, count: number, text?: string): void {
  for (const seq of upTo(count)) connection.send(event(seq, {}, text));
}

/** Stops the listener, which has warned of nothing by then. */
async function stopsWithoutWarning({ stop, done, logs }: Listening): Promise<void> {
  stop.abort();
  await done;
  expect(logs.lines().filter(line => Number(line.level) >= 40)).toEqual([]);
}

const heldBack = (logs: CapturedLogs) => vi.waitFor(() => expect(logged(logs, 'Bluesky stream held back')).toEqual([expect.objectContaining({ level: 20, source: 'bluesky', unhandled: MAX_PENDING })]));

const logged = (logs: CapturedLogs, msg: string) => logs.lines().filter(line => line.msg === msg);

describe('listenToJetstream', () => {
  it('asks for new posts only and hands each one on, in order, until stopped', async () => {
    const listening = listen();
    const connection = await standIn.connection();
    expect(Object.fromEntries(connection.query)).toEqual({ collections: 'app.bsky.feed.post', kinds: 'commit' });
    expect(connection.protocol).toBe('xrpc.v1.json');
    connection.send(event(1));
    connection.send(event(2, { operation: 'delete', record: undefined, cid: undefined }));
    connection.send(event(3, { collection: 'app.bsky.feed.like', record: { subject: {} } }));
    connection.send({ $type: 'message', payload: { $type: 'network.bsky.jetstream.subscribeEvents#identity', seq: 4, did: 'did:plc:x' } });
    connection.send(event(5, { operation: 'update' }));
    connection.send(event(6));
    await vi.waitFor(() => expect(listening.posts).toHaveLength(2));
    expect(logged(listening.logs, 'Bluesky event left out')).toEqual([]);
    expect(logged(listening.logs, 'Bluesky stream opened')).toEqual([expect.objectContaining({ level: 20, source: 'bluesky', cursor: null })]);
    expect(listening.posts).toEqual([
      { uri: 'at://did:plc:7e6kocyzb77xkncplrkoojej/app.bsky.feed.post/3msx1', url: 'https://bsky.app/profile/did:plc:7e6kocyzb77xkncplrkoojej/post/3msx1', text: 'need a pool builder 1', published: new Date(time), seq: 1 },
      { uri: 'at://did:plc:7e6kocyzb77xkncplrkoojej/app.bsky.feed.post/3msx6', url: 'https://bsky.app/profile/did:plc:7e6kocyzb77xkncplrkoojej/post/3msx6', text: 'need a pool builder 6', published: new Date(time), seq: 6 }
    ]);
    listening.stop.abort();
    await listening.done;
    expect(await connection.closed).toEqual({ code: 1000, reason: 'stopped' });
    expect(logged(listening.logs, 'Bluesky stream closed')).toEqual([]);
    expect(listening.logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Bluesky stream stopped', source: 'bluesky', cursor: 6 });
  });

  it('logs each event it cannot read and goes on past it', async () => {
    const listening = listen();
    const connection = await standIn.connection();
    connection.send(Buffer.from('{}'));
    connection.send('not json');
    connection.send({ $type: 'other', payload: { $type: COMMIT, seq: 1 } });
    connection.send({ $type: 'message', payload: { $type: COMMIT, seq: -1 } });
    connection.send(event(2, { did: 'not a did' }));
    connection.send(event(3, { rkey: '../../x' }));
    connection.send(event(4, { time: 'yesterday' }));
    connection.send(event(5, { record: { text: 7 } }));
    connection.send(event(6));
    await vi.waitFor(() => expect(listening.posts.map(post => post.seq)).toEqual([6]));
    expect(logged(listening.logs, 'Bluesky event left out').map(line => [line.source, line.reason, line.seq])).toEqual([
      ['bluesky', 'not text', null],
      ['bluesky', 'not JSON', undefined],
      ['bluesky', 'not a Jetstream message', null],
      ['bluesky', 'not a Jetstream message', null],
      ['bluesky', 'not a commit', 2],
      ['bluesky', 'not a commit', 3],
      ['bluesky', 'not a commit', 4],
      ['bluesky', 'not a post', 5]
    ]);
    expect(logged(listening.logs, 'Bluesky event left out')[1]).toMatchObject({ level: 40, err: { type: 'SyntaxError' } });
    listening.stop.abort();
    await listening.done;
    expect(listening.logs.lines().at(-1)).toMatchObject({ msg: 'Bluesky stream stopped', cursor: 6 });
  });

  it('reconnects from the last event it handled when the stream closes', async () => {
    const listening = listen({ cursor: 41 });
    const opened = await standIn.connection();
    expect(opened.query.get('cursor')).toBe('41');
    opened.send(event(42));
    opened.send({ $type: 'message', payload: { $type: 'network.bsky.jetstream.subscribeEvents#account', seq: 43 } });
    await vi.waitFor(() => expect(listening.posts).toHaveLength(1));
    await vi.waitFor(() => expect(listening.logs.lines().some(line => line.msg === 'Bluesky stream opened')).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 20));
    opened.close(1011);
    const again = await standIn.connection();
    expect(again.query.get('cursor')).toBe('43');
    expect(logged(listening.logs, 'Bluesky stream closed')).toEqual([expect.objectContaining({ level: 40, source: 'bluesky', code: 1011, cursor: 43, retryInMs: 10 })]);
    await vi.waitFor(() => expect(logged(listening.logs, 'Bluesky stream opened').map(line => line.cursor)).toEqual([41, 43]));
    listening.stop.abort();
    await listening.done;
  });

  it('waits longer each time a connection brings nothing readable, up to its longest wait, and starts over once one does', async () => {
    for (let n = 0; n < 4; n += 1) standIn.refuseNext(503);
    const listening = listen();
    const connection = await standIn.connection();
    expect(logged(listening.logs, 'Bluesky stream closed').map(line => line.retryInMs)).toEqual([10, 20, 40, 40]);
    expect(logged(listening.logs, 'Bluesky stream closed')[0]).toMatchObject({ code: 1006, reason: '' });
    expect(logged(listening.logs, 'Bluesky connection failed')[0]).toMatchObject({ level: 40, source: 'bluesky', err: { message: 'Unexpected server response: 503' } });
    connection.send('not json');
    await vi.waitFor(() => expect(logged(listening.logs, 'Bluesky event left out')).toHaveLength(1));
    connection.close(1001);
    const second = await standIn.connection();
    second.send(event(1));
    await vi.waitFor(() => expect(listening.posts).toHaveLength(1));
    second.close(1001);
    const third = await standIn.connection();
    third.send(event(2, { operation: 'delete', record: undefined, cid: undefined }));
    await vi.waitFor(() => expect(listening.logs.lines().at(-1)).toMatchObject({ msg: 'Bluesky stream opened' }));
    await new Promise(resolve => setTimeout(resolve, 20));
    third.close(1001);
    await standIn.connection();
    expect(logged(listening.logs, 'Bluesky stream closed').map(line => line.retryInMs)).toEqual([10, 20, 40, 40, 40, 10, 10]);
    listening.stop.abort();
    await listening.done;
  });

  it('takes a silent stream as dead, closes it and reconnects', async () => {
    const listening = listen({ idleMs: 60 });
    const silent = await standIn.connection();
    expect(await silent.closed).toEqual({ code: 4000, reason: 'quiet' });
    await standIn.connection();
    expect(logged(listening.logs, 'Bluesky stream went quiet')).toEqual([expect.objectContaining({ level: 40, source: 'bluesky', idleMs: 60 })]);
    expect(logged(listening.logs, 'Bluesky stream closed')[0]).toMatchObject({ code: 4000, reason: 'quiet' });
    listening.stop.abort();
    await listening.done;
  });

  it('stays connected while events keep coming, whose handling and the wait for the next are each in time', async () => {
    const idleMs = 400;
    // Handling a post and the gap after it each fit in the time to be quiet, but together they do not.
    const [handlingMs, gapMs] = [idleMs * 0.6, idleMs * 0.65];
    const listening = listen({
      idleMs,
      onPost: async post => {
        await new Promise(resolve => setTimeout(resolve, handlingMs));
        listening.posts.push(post);
      }
    });
    const connection = await standIn.connection();
    const opened = standIn.connections();
    for (const seq of upTo(6)) {
      connection.send(event(seq));
      await new Promise(resolve => setTimeout(resolve, handlingMs + gapMs));
    }
    await vi.waitFor(() => expect(listening.posts.map(post => post.seq)).toEqual(upTo(6)));
    expect(standIn.connections()).toBe(opened);
    await stopsWithoutWarning(listening);
  });

  it('does not call a connection quiet that is slow to close once it was told to stop', async () => {
    const listening = listen({ idleMs: 200 });
    (await standIn.connection()).send(event(1));
    await vi.waitFor(() => expect(listening.posts).toHaveLength(1));
    listening.stop.abort();
    // Nothing else runs meanwhile, so the time to be quiet is up before the close arrives.
    for (const until = performance.now() + 250; performance.now() < until; );
    await listening.done;
    expect(logged(listening.logs, 'Bluesky stream went quiet')).toEqual([]);
  });

  it('gives up on a connection that never opens, and reconnects', async () => {
    standIn.holdNext();
    const listening = listen({ idleMs: 60 });
    await standIn.connection();
    expect(logged(listening.logs, 'Bluesky stream went quiet')).toHaveLength(1);
    expect(logged(listening.logs, 'Bluesky stream closed')).toEqual([expect.objectContaining({ code: 1006 })]);
    listening.stop.abort();
    await listening.done;
  });

  it('stops while a connection is still opening', async () => {
    standIn.holdNext();
    const listening = listen();
    await new Promise(resolve => setTimeout(resolve, 30));
    await stopsWithoutWarning(listening);
    expect(logged(listening.logs, 'Bluesky connection failed')).toEqual([expect.objectContaining({ level: 20, source: 'bluesky', err: expect.objectContaining({ message: 'WebSocket was closed before the connection was established' }) })]);
  });

  it('stops, logged, when the stream sends nothing it can read', async () => {
    const listening = listen();
    const connection = await standIn.connection();
    for (let n = 1; n < MAX_UNREADABLE; n += 1) connection.send('not json');
    connection.send(event(1));
    for (let n = 0; n < MAX_UNREADABLE; n += 1) connection.send({ $type: 'message', payload: { $type: COMMIT, seq: 100 + n } });
    const failed = await listening.done.then(
      () => null,
      (err: unknown) => err
    );
    expect(failed).toBeInstanceOf(JetstreamStopped);
    expect(failed).toMatchObject({ message: 'Bluesky stream failed', cursor: 100 + MAX_UNREADABLE - 1, cause: { message: `Bluesky sent ${MAX_UNREADABLE} events in a row that could not be read` } });
    expect(listening.posts.map(post => post.seq)).toEqual([1]);
    expect(await connection.closed).toEqual({ code: 4001, reason: 'failed' });
  });

  it('has the stream wait while its posts are handled, however many come at once, and leaves none out', async () => {
    const listening = listenHeld();
    const connection = await standIn.connection();
    const opened = standIn.connections();
    const posts = MAX_PENDING * 4;
    sendPosts(connection, posts, LONG);
    await heldBack(listening.logs);
    listening.release();
    await vi.waitFor(() => expect(listening.posts).toHaveLength(posts), { timeout: 5_000 });
    expect(listening.posts.map(post => post.seq)).toEqual(upTo(posts));
    expect(standIn.connections()).toBe(opened);
    await stopsWithoutWarning(listening);
  });

  it('hands on every post once and in order, whatever the size of each burst and wherever the handler is slow', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: MAX_PENDING * 2 }), { minLength: 1, maxLength: 3 }), fc.integer({ min: 1, max: MAX_PENDING }), async (bursts, slowAt) => {
        const seen: number[] = [];
        const listening = listen({
          onPost: async post => {
            if (post.seq % slowAt === 0 && post.seq <= slowAt * 3) await new Promise(resolve => setTimeout(resolve, 10));
            seen.push(post.seq);
          }
        });
        const connection = await standIn.connection();
        let sent = 0;
        for (const burst of bursts) {
          for (let n = 0; n < burst; n += 1) connection.send(event((sent += 1)));
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        await vi.waitFor(() => expect(seen).toHaveLength(sent), { timeout: 4_000 });
        listening.stop.abort();
        await listening.done;
        expect(seen).toEqual(upTo(sent));
      }),
      // Shrinking a failure would wait for posts that never come, again and again.
      { numRuns: 10, endOnFailure: true }
    );
  }, 30_000);

  it('stops, logged, when a post is not handled in time', async () => {
    const listening = listen({ idleMs: 100, onPost: hang });
    const connection = await standIn.connection();
    sendPosts(connection, MAX_PENDING * 2);
    await expect(listening.done).rejects.toMatchObject({ cursor: null, cause: { message: 'No Bluesky event was handled in 100 ms' } });
    expect(await connection.closed).toEqual({ code: 4001, reason: 'failed' });
    expect(logged(listening.logs, 'Bluesky stream failed')).toEqual([expect.objectContaining({ level: 50, source: 'bluesky', cursor: null })]);
    expect(logged(listening.logs, 'Bluesky stream went quiet')).toEqual([]);
  });

  it('stops, logged, when a post is not handled in time after its connection has closed', async () => {
    const listening = listen({ idleMs: 100, onPost: hang });
    const connection = await standIn.connection();
    connection.send(event(1));
    connection.close(1001);
    await expect(listening.done).rejects.toMatchObject({ cursor: null, cause: { message: 'No Bluesky event was handled in 100 ms' } });
  });

  it('stops, logged, when a post is not handled in time while others keep coming', async () => {
    const listening = listen({ idleMs: 150, onPost: hang });
    const connection = await standIn.connection();
    let seq = 0;
    const coming = setInterval(() => connection.send(event((seq += 1))), 20);
    try {
      await expect(listening.done).rejects.toMatchObject({ cause: { message: 'No Bluesky event was handled in 150 ms' } });
    } finally {
      clearInterval(coming);
    }
  });

  it('handles what was sent before the stream closed while it is held back, and reconnects after the last of it', async () => {
    const listening = listenHeld();
    const connection = await standIn.connection();
    const posts = MAX_PENDING * 2;
    sendPosts(connection, posts);
    connection.close(1011);
    await heldBack(listening.logs);
    listening.release();
    const again = await standIn.connection();
    expect(again.query.get('cursor')).toBe(String(posts));
    expect(listening.posts.map(post => post.seq)).toEqual(upTo(posts));
    listening.stop.abort();
    await listening.done;
  });

  it('stops within seconds when the stream does not answer its close', async () => {
    const listening = listen();
    const connection = await standIn.connection();
    connection.ignore();
    connection.send(event(1));
    await vi.waitFor(() => expect(listening.posts).toHaveLength(1));
    listening.stop.abort();
    const ended = await Promise.race([listening.done.then(() => 'stopped'), new Promise(resolve => setTimeout(resolve, 7_000, 'still open'))]);
    expect(ended).toBe('stopped');
  }, 10_000);

  it('stops when told to just as a connection is refused', async () => {
    standIn.refuseNext(503);
    const { logger } = captureLogs();
    const stop = new AbortController();
    const warn = logger.warn.bind(logger);
    logger.warn = ((details: object, msg: string) => {
      warn(details, msg);
      if (msg === 'Bluesky connection failed') stop.abort();
    }) as typeof logger.warn;
    const before = standIn.connections();
    await listenToJetstream({ endpoint: standIn.endpoint, logger, signal: stop.signal, cursor: null, onPost: async () => {}, retry: { firstMs: 10, maxMs: 40 }, idleMs: 5_000 });
    expect(stop.signal.aborted).toBe(true);
    expect(standIn.connections()).toBe(before);
  });

  it('gives a handler time for each post, not for all that wait', async () => {
    const listening = listen({
      idleMs: 150,
      onPost: async post => {
        await new Promise(resolve => setTimeout(resolve, 50));
        listening.posts.push(post);
      }
    });
    const connection = await standIn.connection();
    sendPosts(connection, 6);
    await vi.waitFor(() => expect(listening.posts).toHaveLength(6), { timeout: 2_000 });
    await stopsWithoutWarning(listening);
  });

  it('closes the stream when told to stop while it is held back, and handles nothing that comes after', async () => {
    const listening = listenHeld();
    const connection = await standIn.connection();
    const posts = MAX_PENDING * 4;
    sendPosts(connection, posts, LONG);
    await heldBack(listening.logs);
    await new Promise(resolve => setTimeout(resolve, 200));
    listening.stop.abort();
    expect(await connection.closed).toEqual({ code: 1000, reason: 'stopped' });
    listening.release();
    await listening.done;
    // Only what came before it was held back was read; a few more fit in the last piece read.
    expect(listening.posts.length).toBeLessThan(MAX_PENDING * 1.25);
    expect(logged(listening.logs, 'Bluesky events left for the next connection')).toEqual([expect.objectContaining({ level: 20, source: 'bluesky', events: posts - listening.posts.length })]);
    expect(listening.logs.lines().at(-1)).toMatchObject({ msg: 'Bluesky stream stopped', cursor: listening.posts.length });
  });

  it('is read again only once every post that waits is handled', async () => {
    const [half, rest] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const seen: number[] = [];
    const listening = listen({
      onPost: async post => {
        await (post.seq <= MAX_PENDING / 2 ? half : rest).promise;
        seen.push(post.seq);
      }
    });
    const connection = await standIn.connection();
    sendPosts(connection, MAX_PENDING * 4, LONG);
    await heldBack(listening.logs);
    half.resolve();
    await vi.waitFor(() => expect(seen).toHaveLength(MAX_PENDING / 2));
    await new Promise(resolve => setTimeout(resolve, 200));
    listening.stop.abort();
    await connection.closed;
    rest.resolve();
    await listening.done;
    expect(seen.length).toBeLessThan(MAX_PENDING * 1.25);
  });

  it('stops, logged, when a post fails after its connection has closed', async () => {
    let closedNow = () => {};
    const closing = new Promise<void>(resolve => (closedNow = resolve));
    const failure = new Error('lost the database while the stream closed');
    const listening = listen({
      onPost: async () => {
        await closing;
        throw failure;
      }
    });
    const connection = await standIn.connection();
    connection.send(event(1));
    await new Promise(resolve => setTimeout(resolve, 30));
    connection.close(1001);
    await connection.closed;
    await new Promise(resolve => setTimeout(resolve, 30));
    closedNow();
    await expect(listening.done).rejects.toMatchObject({ cursor: null, cause: failure });
  });

  it('stops, logged, when a post cannot be handled, and hands on nothing after it', async () => {
    const failure = new Error('database is down');
    const handled: number[] = [];
    const listening = listen({
      onPost: async post => {
        handled.push(post.seq);
        if (post.seq === 2) throw failure;
      }
    });
    const connection = await standIn.connection();
    connection.send(event(1));
    connection.send(event(2));
    connection.send(event(3));
    const failed = await listening.done.then(
      () => null,
      (err: unknown) => err
    );
    expect(failed).toBeInstanceOf(JetstreamStopped);
    expect(failed).toMatchObject({ message: 'Bluesky stream failed', cursor: 1, cause: failure });
    expect(handled).toEqual([1, 2]);
    expect(await connection.closed).toEqual({ code: 4001, reason: 'failed' });
    expect(logged(listening.logs, 'Bluesky stream failed')).toEqual([expect.objectContaining({ level: 50, source: 'bluesky', cursor: 1, err: expect.objectContaining({ message: 'database is down' }) })]);
  });

  it('waits before it reconnects', async () => {
    standIn.refuseNext(503);
    const started = Date.now();
    const listening = listen({ retry: { firstMs: 250, maxMs: 250 } });
    await standIn.connection();
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
    listening.stop.abort();
    await listening.done;
  });

  it('stops while it waits to reconnect', async () => {
    standIn.refuseNext(503);
    const listening = listen({ retry: { firstMs: 60_000, maxMs: 60_000 } });
    await vi.waitFor(() => expect(logged(listening.logs, 'Bluesky stream closed')).toHaveLength(1));
    const started = Date.now();
    listening.stop.abort();
    await listening.done;
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('listenToJetstream, stopped before it starts', () => {
  it('opens nothing', async () => {
    const before = standIn.connections();
    const stop = new AbortController();
    stop.abort();
    const logs = captureLogs();
    await listenToJetstream({ endpoint: standIn.endpoint, logger: logs.logger, signal: stop.signal, cursor: 7, onPost: async () => {}, retry: { firstMs: 10, maxMs: 40 }, idleMs: 5_000 });
    expect(standIn.connections()).toBe(before);
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 20, msg: 'Bluesky stream stopped', source: 'bluesky', cursor: 7 })]);
  });
});

describe('blueskyFind', () => {
  const post: BlueskyPost = { uri: 'at://did:plc:a/app.bsky.feed.post/1', url: 'https://bsky.app/profile/did:plc:a/post/1', text: 'We NEED a builder for our pool!', published: new Date(time), seq: 9 };

  it('reads a post that holds every word of the phrase, and none to leave out, as a find', () => {
    expect(blueskyFind(post, { text: 'need pool builder', exclusions: ['agency'] })).toEqual({ url: post.url, title: null, snippet: post.text, published: { at: new Date(time), precision: 'time' }, source: 'bluesky' });
    expect(blueskyFind(post, { text: 'need pool designer', exclusions: [] })).toBeNull();
    expect(blueskyFind(post, { text: 'pool', exclusions: ['our pool'] })).toBeNull();
    expect(blueskyFind({ ...post, text: '𝗡𝗲𝗲𝗱 𝗮 𝗽𝗼𝗼𝗹 𝗯𝘂𝗶𝗹𝗱𝗲𝗿, 𝗮𝗴𝗲𝗻𝗰𝘆 𝗼𝗻𝗹𝘆' }, { text: 'need pool builder', exclusions: ['Agency only'] })).toBeNull();
  });
});
