import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finds, searches, streamCursors, workspaceFinds, workspaces } from '../db/schema.js';
import type { KeySettings } from '../providers/keys.js';
import { MAX_UNREADABLE } from '../sources/jetstream.js';
import { appConnection, ownerConnection } from '../testing/database.js';
import { JETSTREAM_COMMIT, jetstreamPost, startJetstreamStandIn, type JetstreamStandIn } from '../testing/jetstream-stand-in.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { BLUESKY_STREAM, listenToBluesky, type LiveSettings } from './live.js';
import { deliver } from './runs.js';
import { saveSearch, type NewSearch } from './searches.js';

const { db, pool } = appConnection();
let standIn: JetstreamStandIn;
beforeAll(async () => {
  standIn = await startJetstreamStandIn();
});
afterAll(async () => {
  await standIn.close();
  await pool.end();
});

const keys: KeySettings = { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx-app' } }, sealKey: randomBytes(32) };
const settingsOf = (overrides: Partial<LiveSettings> = {}): LiveSettings => ({ endpoint: standIn.endpoint, mode: 'hosted', retry: { firstMs: 10, maxMs: 40 }, idleMs: 5_000, restartMs: 10, giveUpAfter: 3, reloadMs: 0, saveMs: 0, ...overrides });
/** After every date the runner's tests dispatch at, so they never reach these searches' queries and first runs. */
const SAVED_AT = new Date('2500-01-01T00:00:00.000Z');
/** Words no other test's search asks for, since the listener matches every search on Bluesky. */
const newPhrase = () => `need a deck builder ${randomUUID().slice(0, 8)}`;
const search = (phrase: string): NewSearch => ({ name: 'Deck leads', phrases: [phrase], exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '24h', frequency: '1h' });
const newWorkspace = async () => (await db.insert(workspaces).values({ name: 'Live test' }).returning({ id: workspaces.id }))[0]!.id;
const findsOf = (workspaceId: string) =>
  db
    .select({ url: finds.url, title: finds.title, site: finds.site, publishedAt: finds.publishedAt, searchId: workspaceFinds.searchId })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .where(eq(workspaceFinds.workspaceId, workspaceId));
const savedCursor = async () => (await db.select({ cursor: streamCursors.cursor }).from(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM)))[0]?.cursor ?? null;
const postUrl = (seq: number) => `https://bsky.app/profile/did:plc:7e6kocyzb77xkncplrkoojej/post/3msx${seq}`;

function listen(settings: LiveSettings, clock: () => Date = () => new Date(), on = db): { stop: AbortController; done: Promise<void>; logs: CapturedLogs } {
  const logs = captureLogs();
  const stop = new AbortController();
  return { stop, logs, done: listenToBluesky(on, logs.logger, settings, stop.signal, clock) };
}

/** Has the database refuse to store the post while `work` runs, or until it calls `allow`. */
async function refusing(seq: number, work: (allow: () => Promise<unknown>) => Promise<void>): Promise<void> {
  const owner = ownerConnection();
  const constraint = sql.identifier(`refuses_${seq}`);
  const allow = () => owner.db.execute(sql`alter table ${finds} drop constraint if exists ${constraint}`);
  await owner.db.execute(sql`alter table ${finds} add constraint ${constraint} check (url <> ${sql.raw(`'${postUrl(seq)}'`)}) not valid`);
  try {
    await work(allow);
  } finally {
    await allow();
    await owner.pool.end();
  }
}

describe('listenToBluesky', () => {
  it('gives each new post to every workspace with a search it matches that is not paused, and starts again where it stopped', async () => {
    await db.delete(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
    const [matched, alsoMatched, paused, other] = [await newWorkspace(), await newWorkspace(), await newWorkspace(), await newWorkspace()];
    const [phrase, otherPhrase] = [newPhrase(), newPhrase()];
    const matchedSearch = await saveSearch(db, captureLogs().logger, keys, matched, search(phrase), SAVED_AT);
    const alsoMatchedSearch = await saveSearch(db, captureLogs().logger, keys, alsoMatched, search(phrase), SAVED_AT);
    const pausedSearch = await saveSearch(db, captureLogs().logger, keys, paused, search(phrase), SAVED_AT);
    await db.update(searches).set({ pausedAt: new Date() }).where(eq(searches.id, pausedSearch));
    const otherSearch = await saveSearch(db, captureLogs().logger, keys, other, search(otherPhrase), SAVED_AT);
    const first = listen(settingsOf());
    const connection = await standIn.connection();
    expect(connection.query.get('cursor')).toBeNull();
    connection.send(jetstreamPost(1, {}, `We ${phrase.toUpperCase()} this spring`));
    connection.send(jetstreamPost(2, {}, `We ${phrase}, but for hire posts only`));
    connection.send(jetstreamPost(3, {}, `${otherPhrase}?`));
    await expect.poll(() => findsOf(other), { timeout: 5_000 }).toHaveLength(1);
    expect(await findsOf(matched)).toEqual([{ url: postUrl(1), title: null, site: 'bluesky', publishedAt: new Date('2026-12-21T15:29:59.123Z'), searchId: matchedSearch }]);
    expect(await findsOf(alsoMatched)).toEqual([expect.objectContaining({ url: postUrl(1), searchId: alsoMatchedSearch })]);
    expect(await findsOf(other)).toEqual([expect.objectContaining({ url: postUrl(3), searchId: otherSearch })]);
    expect(await findsOf(paused)).toEqual([]);
    expect(first.logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Bluesky post found', uri: 'at://did:plc:7e6kocyzb77xkncplrkoojej/app.bsky.feed.post/3msx1', recipients: 2, given: 2 }));
    first.stop.abort();
    await first.done;
    expect(await savedCursor()).toBe(3);
    expect(first.logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Bluesky listener stopped', cursor: 3 });

    // Jetstream sends the event at the cursor again, and its post is given once.
    const second = listen(settingsOf());
    const again = await standIn.connection();
    expect(again.query.get('cursor')).toBe('3');
    again.send(jetstreamPost(3, {}, `${otherPhrase}?`));
    again.send(jetstreamPost(4, {}, `${otherPhrase} again`));
    await expect.poll(() => findsOf(other), { timeout: 5_000 }).toHaveLength(2);
    second.stop.abort();
    await second.done;
    expect(await savedCursor()).toBe(4);
  });

  it('saves its place only once `saveMs` has passed, and reads the searches again only once `reloadMs` has', async () => {
    await db.delete(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
    let now = new Date('2026-12-21T16:00:00.000Z');
    const clock = () => now;
    const [early, late] = [await newWorkspace(), await newWorkspace()];
    const [earlyPhrase, latePhrase] = [newPhrase(), newPhrase()];
    await saveSearch(db, captureLogs().logger, keys, early, search(earlyPhrase), SAVED_AT);
    const listening = listen(settingsOf({ reloadMs: 60_000, saveMs: 5_000 }), clock);
    const connection = await standIn.connection();
    connection.send(jetstreamPost(10, {}, earlyPhrase));
    await expect.poll(() => findsOf(early), { timeout: 5_000 }).toHaveLength(1);
    expect(await savedCursor()).toBeNull();
    // Saved after the searches were read, so it is matched only once they are read again.
    await saveSearch(db, captureLogs().logger, keys, late, search(latePhrase), SAVED_AT);
    connection.send(jetstreamPost(11, {}, latePhrase));
    connection.send(jetstreamPost(12, {}, `${earlyPhrase} twice`));
    await expect.poll(() => findsOf(early), { timeout: 5_000 }).toHaveLength(2);
    expect(await findsOf(late)).toEqual([]);
    now = new Date(now.getTime() + 60_000);
    connection.send(jetstreamPost(13, {}, latePhrase));
    await expect.poll(() => findsOf(late), { timeout: 5_000 }).toEqual([expect.objectContaining({ url: postUrl(13) })]);
    expect(await savedCursor()).toBe(13);
    expect(listening.logs.lines().filter(line => line.msg === 'Bluesky place saved')).toEqual([expect.objectContaining({ level: 20, cursor: 13 })]);
    listening.stop.abort();
    await listening.done;
  });

  it('logs a failure of the stream and listens again from the last event it read', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const listening = listen(settingsOf());
    const connection = await standIn.connection();
    connection.send(jetstreamPost(20, {}, phrase));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    for (let n = 0; n < MAX_UNREADABLE; n += 1) connection.send({ $type: 'message', payload: { $type: JETSTREAM_COMMIT, seq: 100 + n } });
    // The events it could not read were left out, so it picks up after the last of them.
    const restarted = await standIn.connection();
    expect(restarted.query.get('cursor')).toBe(String(100 + MAX_UNREADABLE - 1));
    expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Bluesky listener stopped on a failure; it listens again after a wait', cursor: 100 + MAX_UNREADABLE - 1 }));
    // Failures on different events are not in a row, so more of them than `giveUpAfter` do not end it.
    let latest = restarted;
    for (const start of [1_000, 2_000, 3_000]) {
      for (let n = 0; n < MAX_UNREADABLE; n += 1) latest.send({ $type: 'message', payload: { $type: JETSTREAM_COMMIT, seq: start + n } });
      latest = await standIn.connection();
      expect(latest.query.get('cursor')).toBe(String(start + MAX_UNREADABLE - 1));
    }
    latest.send(jetstreamPost(4_000, {}, `${phrase} at last`));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(2);
    listening.stop.abort();
    await listening.done;
  });

  it('passes over a post it fails to store again and again while its database answers, and stores the next one', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 5_000_000 + Math.floor(Math.random() * 1_000_000);
    await refusing(seq, async () => {
      const listening = listen(settingsOf());
      let connection = await standIn.connection();
      connection.send(jetstreamPost(seq - 1, {}, phrase));
      for (let failure = 1; failure <= 3; failure += 1) {
        connection.send(jetstreamPost(seq, {}, `${phrase} again`));
        connection = await standIn.connection();
      }
      // Its place is saved past the post, which Jetstream still sends again, as it does every event at the cursor.
      expect(connection.query.get('cursor')).toBe(String(seq));
      expect(await savedCursor()).toBe(seq);
      connection.send(jetstreamPost(seq, {}, `${phrase} again`));
      connection.send(jetstreamPost(seq + 1, {}, `${phrase} at last`));
      await expect.poll(async () => (await findsOf(workspaceId)).map(find => find.url).sort(), { timeout: 5_000 }).toEqual([postUrl(seq - 1), postUrl(seq + 1)]);
      expect(listening.logs.lines().filter(line => line.msg === 'Bluesky post left out: it failed again and again')).toEqual([expect.objectContaining({ level: 50, seq, failures: 3, uri: expect.stringContaining(String(seq)), err: expect.anything() })]);
      listening.stop.abort();
      await listening.done;
    });
  });

  it('gives up, failing the worker, when the database does not take its place either, without passing the post', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const own = appConnection();
    const listening = listen(settingsOf({ reloadMs: 60_000 }), () => new Date(), own.db);
    const connection = await standIn.connection();
    connection.send(jetstreamPost(30, {}, phrase));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    // Its database is gone, so the next post it matches cannot be stored.
    await own.pool.end();
    connection.send(jetstreamPost(31, {}, `${phrase} again`));
    for (let restart = 1; restart < 3; restart += 1) {
      const again = await standIn.connection();
      expect(again.query.get('cursor')).toBe('30');
      again.send(jetstreamPost(31, {}, `${phrase} again`));
    }
    await expect(listening.done).rejects.toThrow(/stream_cursors/);
    expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Bluesky listener gave up: it could not save its place past a post it failed on', cursor: 30, seq: 31, failures: 3 }));
    expect(listening.logs.lines().filter(line => line.msg === 'Bluesky listener stopped on a failure; it listens again after a wait')).toHaveLength(2);
    expect(await findsOf(workspaceId)).toHaveLength(1);
  });

  it('starts again at the first post when it fails on that one, with no place saved yet', async () => {
    await db.delete(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 6_000_000 + Math.floor(Math.random() * 1_000_000);
    await refusing(seq, async allow => {
      const listening = listen(settingsOf());
      const connection = await standIn.connection();
      expect(connection.query.get('cursor')).toBeNull();
      connection.send(jetstreamPost(seq, {}, phrase));
      const again = await standIn.connection();
      expect(again.query.get('cursor')).toBe(String(seq));
      await allow();
      again.send(jetstreamPost(seq, {}, phrase));
      await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
      listening.stop.abort();
      await listening.done;
    });
  });

  it('gives up when the stream itself keeps failing on the same event, with no post to leave out', async () => {
    const listening = listen(settingsOf());
    for (let failure = 1; failure <= 3; failure += 1) {
      const connection = await standIn.connection();
      for (let n = 0; n < MAX_UNREADABLE; n += 1) connection.send({ $type: 'message', payload: { $type: JETSTREAM_COMMIT, seq: 700 } });
    }
    await expect(listening.done).rejects.toThrow('Bluesky stream failed');
    expect(listening.logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Bluesky listener gave up: its stream failed again and again', cursor: 700, failures: 3 });
  });

  it('stops when told to while a post it is storing fails, rather than waiting to listen again', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const name = `live-stop-${randomUUID().slice(0, 8)}`;
    const own = appConnection(name);
    const listening = listen(settingsOf(), () => new Date(), own.db);
    const connection = await standIn.connection();
    // The same find, stored but not committed, holds the listener's insert until its query is cancelled.
    await db.transaction(async tx => {
      await deliver(tx, [{ url: postUrl(40), title: null, published: { at: new Date(), precision: 'time' }, site: 'bluesky' }], [], new Date());
      connection.send(jetstreamPost(40, {}, phrase));
      await expect.poll(() => sessionsWaitingForLock(db, name, finds), { timeout: 5_000 }).toBe(1);
      listening.stop.abort();
      await tx.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity where application_name = ${name}`);
      await listening.done;
    });
    expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Bluesky listener stopped on a failure; it listens again after a wait' }));
    expect(listening.logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Bluesky listener stopped' });
    expect(await findsOf(workspaceId)).toEqual([]);
    await own.pool.end();
  });
});
