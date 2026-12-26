import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finds, findScores, searches, streamCursors, workspaceFinds, workspaces } from '../db/schema.js';
import { STANDARD_MODELS } from '../ai/models.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { MAX_PENDING, MAX_UNREADABLE } from '../sources/jetstream.js';
import { appConnection, ownerConnection } from '../testing/database.js';
import { answerScores, claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from '../testing/claude-stand-in.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { JETSTREAM_COMMIT, jetstreamPost, startJetstreamStandIn, type JetstreamStandIn } from '../testing/jetstream-stand-in.js';
import { givePlan, randomWord } from '../testing/finds.js';
import { impatient, TOO_SLOW_MS } from '../testing/impatient.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { BLUESKY_STREAM, listenToBluesky, type LiveSettings } from './live.js';
import { findLink } from './plan.js';
import { deliver } from './runs.js';
import { saveSearch, type NewSearch } from './searches.js';

const { db, pool } = appConnection();
let standIn: JetstreamStandIn;
let claude: SearchStandIn;
beforeAll(async () => {
  standIn = await startJetstreamStandIn();
  claude = await startSearchStandIn();
  answerScores(claude);
});
afterAll(async () => {
  await standIn.close();
  await claude.close();
  await pool.end();
});

const keys: KeySettings = { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx-app' }, anthropic: { apiKey: 'claude-app' } }, sealKey: randomBytes(32) };
const settingsOf = (overrides: Partial<LiveSettings> = {}): LiveSettings => ({ endpoint: standIn.endpoint, keys, claude: claude.origin, retry: { firstMs: 10, maxMs: 40 }, idleMs: 5_000, restartMs: 10, giveUpAfter: 3, mostWaiting: 100, reloadMs: 0, saveMs: 0, ...overrides });
/** After every date the runner's tests dispatch at, so they never reach these searches' queries and first runs. */
const SAVED_AT = new Date('2500-01-01T00:00:00.000Z');
/** Words no other test's search asks for, since the listener matches every search on Bluesky. */
const newPhrase = () => `need a deck builder ${randomWord()}`;
const search = (phrase: string): NewSearch => ({ name: 'Deck leads', language: 'en', sells: 'service', offer: 'Decks in Denver', audience: 'Homeowners', painPoints: ['no builder calls back'], charges: 'job', phrases: [phrase], exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '24h', frequency: '1h' });
/** A workspace whose searches the free sources run for: one with a paid plan, or on the lifetime plan since `lifetimeAt`. */
const newWorkspace = async (lifetimeAt: Date | null = null) => {
  const [{ id }] = (await db.insert(workspaces).values({ name: 'Live test', lifetimeAt }).returning({ id: workspaces.id })) as [{ id: string }];
  if (lifetimeAt === null) await givePlan(db, id);
  return id;
};
/** Saves a workspace on the lifetime plan the keys its searches run on. */
const saveOwnKeys = async (workspaceId: string) => {
  for (const provider of ['perplexity', 'anthropic'] as const) await saveProviderKey(db, captureLogs().logger, keys.sealKey, workspaceId, provider, { apiKey: `own-${workspaceId}` }, new Date());
};
/** Has Claude take no more calls on the workspace's own key for now, and answer on every other. */
const limitKeyOf = (workspaceId: string) => claude.respond(MESSAGES_PATH, request => (request.headers.authorization === `Bearer own-${workspaceId}` ? { status: 429, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } } } : claudeAnswer(PLAIN_SCORE)));
/** Has Claude answer too late on the workspace's own key, with a picked effort that is sent again few times, and in time on every other. */
const slowFor = async (workspaceId: string) => {
  await db.update(workspaces).set({ claudeModels: { ...STANDARD_MODELS, reading: { model: 'claude-opus-5-6', effort: 'high' } } }).where(eq(workspaces.id, workspaceId));
  claude.respond(MESSAGES_PATH, request => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: request.headers.authorization === `Bearer own-${workspaceId}` ? TOO_SLOW_MS : 0 }));
};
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
    expect(first.logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Bluesky posts given out', uris: ['at://did:plc:7e6kocyzb77xkncplrkoojej/app.bsky.feed.post/3msx1'], recipients: 2, given: 2 }));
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

  it('leaves out, alone, a post it fails to store again and again while its database answers', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 5_000_000 + Math.floor(Math.random() * 1_000_000);
    await refusing(seq, async () => {
      const listening = listen(settingsOf());
      const connection = await standIn.connection();
      for (const each of [seq - 1, seq, seq + 1]) connection.send(jetstreamPost(each, {}, `${phrase} ${each}`));
      await expect.poll(async () => (await findsOf(workspaceId)).map(find => find.url).sort(), { timeout: 5_000 }).toEqual([postUrl(seq - 1), postUrl(seq + 1)]);
      expect(listening.logs.lines().filter(line => line.msg === 'Bluesky post left out: it failed again and again')).toEqual([expect.objectContaining({ level: 50, seq, failures: 3, uri: expect.stringContaining(String(seq)), err: expect.anything() })]);
      expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Bluesky post not given out; it is tried again after a wait', seq, failures: 2, err: expect.anything() }));
      listening.stop.abort();
      await listening.done;
      expect(await savedCursor()).toBe(seq + 1);
    });
  });

  it('gives up, failing the worker, when the database does not take its place either, without passing the post', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    await db.delete(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
    const own = appConnection();
    const listening = listen(settingsOf({ reloadMs: 60_000, saveMs: 60_000 }), () => new Date(), own.db);
    const connection = await standIn.connection();
    connection.send(jetstreamPost(30, {}, phrase));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    // Its database is gone, so the next post it matches cannot be stored.
    await own.pool.end();
    connection.send(jetstreamPost(31, {}, `${phrase} again`));
    await expect(listening.done).rejects.toThrow(/stream_cursors/);
    expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Bluesky listener gave up: it could not save its place past a post it failed on', seq: 31, failures: 3 }));
    expect(listening.logs.lines().filter(line => line.msg === 'Bluesky post not given out; it is tried again after a wait')).toHaveLength(2);
    expect(await findsOf(workspaceId)).toHaveLength(1);
    expect(await savedCursor()).toBeNull();
  });

  it('starts again at the first post when reading it fails, with no place saved yet', async () => {
    await db.delete(streamCursors).where(eq(streamCursors.stream, BLUESKY_STREAM));
    const seq = 6_000_000 + Math.floor(Math.random() * 1_000_000);
    const own = appConnection();
    const listening = listen(settingsOf(), () => new Date(), own.db);
    const first = await standIn.connection();
    expect(first.query.get('cursor')).toBeNull();
    await own.pool.end();
    first.send(jetstreamPost(seq, {}, 'anything'));
    for (let failure = 2; failure <= 3; failure += 1) {
      const again = await standIn.connection();
      expect(again.query.get('cursor')).toBe(String(seq));
      again.send(jetstreamPost(seq, {}, 'anything'));
    }
    await expect(listening.done).rejects.toThrow('Bluesky stream failed');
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
      await deliver(tx, captureLogs().logger, [{ url: postUrl(40), urlHash: findLink(postUrl(40)).urlHash, title: null, published: { at: new Date(), precision: 'time' }, site: 'bluesky', scores: [] }], new Date());
      connection.send(jetstreamPost(40, {}, phrase));
      await expect.poll(() => sessionsWaitingForLock(db, name, finds), { timeout: 5_000 }).toBe(1);
      listening.stop.abort();
      await tx.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity where application_name = ${name}`);
      await listening.done;
    });
    expect(listening.logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Bluesky listener stopped while it gave out a post, which it reads again when it next starts', seq: 40, err: expect.anything() }));
    expect(listening.logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Bluesky listener stopped' });
    expect(await findsOf(workspaceId)).toEqual([]);
    await own.pool.end();
  });

  it.each([
    ['is down', { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }],
    ['turns down the app’s key', { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid key' } } }],
    ['has no such model for the app’s key', { status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'model: claude-haiku-5-5' } } }]
  ])('keeps a post waiting while Claude %s, however long, its place before it, and gives it with its score once Claude answers', async (_what, away) => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 7_000_000 + Math.floor(Math.random() * 1_000_000);
    claude.respond(MESSAGES_PATH, () => away);
    const listening = listen(settingsOf({ giveUpAfter: 2 }));
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq, {}, `${phrase} in Denver`));
    connection.send(jetstreamPost(seq + 1, {}, 'nothing to see'));
    const waits = () => listening.logs.lines().filter(line => line.msg === 'Bluesky post not given out; it is tried again after a wait');
    // More failures than a post at fault is given.
    await expect.poll(() => waits().length, { timeout: 5_000 }).toBeGreaterThan(4);
    expect(waits().at(-1)).toMatchObject({ level: 50, seq, waiting: 1, failures: 0 });
    // Both posts are read, and the place saved after each is still that of the one that waits.
    await expect.poll(() => listening.logs.lines().filter(line => line.msg === 'Bluesky place saved').map(line => line.cursor), { timeout: 5_000 }).toEqual([seq, seq]);
    expect(await savedCursor()).toBe(seq);
    claude.respond(MESSAGES_PATH, () => claudeAnswer({ inLanguage: true, type: 'gig', intent: 64, summary: 'Wants a deck.', location: null, budget: '$900' }));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    answerScores(claude);
    expect(await db.select({ type: findScores.type, intent: findScores.intent }).from(findScores).where(eq(findScores.workspaceId, workspaceId))).toEqual([{ type: 'gig', intent: 64 }]);
    expect(claude.received().map(claudeRequest)).toContainEqual(expect.objectContaining({ context: { offer: 'Decks in Denver', audience: 'Homeowners', painPoints: ['no builder calls back'], business: null, phrases: [phrase], examples: [] }, input: { title: null, text: `${phrase} in Denver` } }));
    listening.stop.abort();
    await listening.done;
    expect(await savedCursor()).toBe(seq + 1);
  });

  it('gives a post to the rest at once while Claude limits one workspace’s own key, and to that one once it may', async () => {
    const [rest, limited] = [await newWorkspace(), await newWorkspace(SAVED_AT)];
    const [phrase, other] = [newPhrase(), newPhrase()];
    await saveOwnKeys(limited);
    for (const workspaceId of [rest, limited]) await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    await saveSearch(db, captureLogs().logger, keys, rest, search(other), SAVED_AT);
    const seq = 9_400_000 + Math.floor(Math.random() * 1_000_000);
    limitKeyOf(limited);
    const listening = listen(settingsOf({ giveUpAfter: 1_000 }));
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq, {}, phrase));
    connection.send(jetstreamPost(seq + 1, {}, other));
    await expect.poll(async () => (await findsOf(rest)).map(find => find.url).sort(), { timeout: 5_000 }).toEqual([postUrl(seq), postUrl(seq + 1)]);
    // Its place stays at the post one workspace still waits for.
    await expect.poll(savedCursor, { timeout: 5_000 }).toBe(seq);
    expect(await findsOf(limited)).toEqual([]);
    answerScores(claude);
    await expect.poll(async () => (await findsOf(limited)).map(find => find.url), { timeout: 5_000 }).toEqual([postUrl(seq)]);
    listening.stop.abort();
    await listening.done;
    expect(await savedCursor()).toBe(seq + 1);
  });

  it.each([
    ['whose own key Claude limits again and again', limitKeyOf, 'limited', 3],
    ['Claude is too slow for', slowFor, 'tooSlow', 1]
  ] as const)('leaves a post out, logged, for a workspace %s', async (_which, hinder, reason, tries) => impatient(async () => {
    const [rest, limited] = [await newWorkspace(), await newWorkspace(SAVED_AT)];
    const phrase = newPhrase();
    await saveOwnKeys(limited);
    for (const workspaceId of [rest, limited]) await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 9_500_000 + Math.floor(Math.random() * 1_000_000);
    await hinder(limited);
    const listening = listen(settingsOf({ giveUpAfter: tries }));
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq, {}, phrase));
    const leftOut = () => listening.logs.lines().filter(line => line.msg === 'Bluesky posts left out for the workspaces Claude limits or is too slow for');
    await expect.poll(leftOut, { timeout: 5_000 }).toHaveLength(1);
    expect(leftOut()[0]).toMatchObject({ level: 50, limited: [], tooSlow: [], [reason]: [limited], uris: [expect.stringMatching(new RegExp(`/3msx${seq}$`))], tries });
    listening.stop.abort();
    await listening.done;
    answerScores(claude);
    expect([await findsOf(rest), await findsOf(limited)].map(list => list.length)).toEqual([1, 0]);
    expect(await savedCursor()).toBe(seq);
  }));

  it('reads on while Claude takes its time, however many posts come', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 9_000_000 + Math.floor(Math.random() * 1_000_000);
    const before = claude.received().length;
    claude.answer(MESSAGES_PATH, { ...claudeAnswer(PLAIN_SCORE), delayMs: 1_500 });
    const listening = listen(settingsOf({ reloadMs: 60_000, saveMs: 60_000 }));
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq, {}, phrase));
    await expect.poll(() => claude.received().length, { timeout: 5_000 }).toBe(before + 1);
    // Twice as many as may wait to be read, in halves, so only a held-up reader runs over.
    for (const half of [0, 1]) {
      for (let n = 1; n <= MAX_PENDING; n += 1) connection.send(jetstreamPost(seq + half * MAX_PENDING + n, {}, 'nothing to see'));
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    expect(await findsOf(workspaceId)).toEqual([]);
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    listening.stop.abort();
    await listening.done;
    expect(await savedCursor()).toBe(seq + 2 * MAX_PENDING);
    expect(listening.logs.lines().filter(line => Number(line.level) >= 40)).toEqual([]);
  });

  it('reads no further while as many posts wait as may, and gives each once there is room', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 9_100_000 + Math.floor(Math.random() * 1_000_000);
    claude.respond(MESSAGES_PATH, () => ({ status: 529, headers: { 'x-should-retry': 'false' }, body: {} }));
    const listening = listen(settingsOf({ mostWaiting: 2 }));
    const connection = await standIn.connection();
    for (let n = 0; n < 4; n += 1) connection.send(jetstreamPost(seq + n, {}, `${phrase} ${n}`));
    const waiting = () => listening.logs.lines().filter(line => line.msg === 'Bluesky post not given out; it is tried again after a wait').map(line => Number(line.waiting));
    // The first post is tried many times before the second is read, so only tries with both waiting count.
    await expect.poll(() => waiting().filter(posts => posts >= 2).length, { timeout: 5_000 }).toBeGreaterThan(5);
    expect(Math.max(...waiting())).toBe(2);
    answerScores(claude);
    await expect.poll(async () => (await findsOf(workspaceId)).map(find => find.url).sort(), { timeout: 5_000 }).toEqual([0, 1, 2, 3].map(n => postUrl(seq + n)));
    listening.stop.abort();
    await listening.done;
    expect(await savedCursor()).toBe(seq + 3);
  });

  it('takes a post once when the stream runs over and sends it again while it waits for room', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 9_200_000 + Math.floor(Math.random() * 1_000_000);
    claude.respond(MESSAGES_PATH, () => ({ status: 529, headers: { 'x-should-retry': 'false' }, body: {} }));
    const listening = listen(settingsOf({ mostWaiting: 1 }));
    let connection = await standIn.connection();
    const matching = () => [0, 1, 2].forEach(n => connection.send(jetstreamPost(seq + n, {}, `${phrase} ${n}`)));
    // The second post waits for room while the stream runs over, twice.
    for (let run = 0; run < 2; run += 1) {
      matching();
      await expect.poll(() => listening.logs.lines().some(line => line.waiting === 1), { timeout: 5_000 }).toBe(true);
      // The first post is read once its place is saved; a stream that breaks before then goes back further.
      await expect.poll(() => listening.logs.lines().some(line => line.msg === 'Bluesky place saved' && line.cursor === seq), { timeout: 5_000 }).toBe(true);
      for (let n = 0; n <= MAX_PENDING; n += 1) connection.send(jetstreamPost(seq + 3 + n, {}, 'nothing to see'));
      connection = await standIn.connection();
      expect(connection.query.get('cursor')).toBe(String(seq));
    }
    matching();
    answerScores(claude);
    await expect.poll(async () => (await findsOf(workspaceId)).map(find => find.url).sort(), { timeout: 5_000 }).toEqual([0, 1, 2].map(n => postUrl(seq + n)));
    listening.stop.abort();
    await listening.done;
    const givenOut = listening.logs.lines().filter(line => line.msg === 'Bluesky posts given out').flatMap(line => line.uris as string[]);
    expect(givenOut.map(uri => uri.split('/').at(-1))).toEqual([0, 1, 2].map(n => `3msx${seq + n}`));
  });

  it('warns of a post it drops because no search on its query can take it any more', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    const searchId = await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 9_300_000 + Math.floor(Math.random() * 1_000_000);
    const listening = listen(settingsOf({ reloadMs: 60_000 }));
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq, {}, phrase));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    await db.update(searches).set({ pausedAt: new Date() }).where(eq(searches.id, searchId));
    connection.send(jetstreamPost(seq + 1, {}, phrase));
    const dropped = () => listening.logs.lines().filter(line => line.msg === 'Bluesky posts dropped: no search on their query can take them');
    await expect.poll(dropped, { timeout: 5_000 }).toHaveLength(1);
    expect(dropped()[0]).toMatchObject({ level: 40, uris: [expect.stringMatching(new RegExp(`/3msx${seq + 1}$`))] });
    listening.stop.abort();
    await listening.done;
    expect(await findsOf(workspaceId)).toHaveLength(1);
  });

  it('stops at once when told to while Claude scores a post, which it reads again when it next starts', async () => {
    const workspaceId = await newWorkspace();
    const phrase = newPhrase();
    await saveSearch(db, captureLogs().logger, keys, workspaceId, search(phrase), SAVED_AT);
    const seq = 8_000_000 + Math.floor(Math.random() * 1_000_000);
    const listening = listen(settingsOf());
    const connection = await standIn.connection();
    connection.send(jetstreamPost(seq - 1, {}, 'nothing to see'));
    await expect.poll(savedCursor, { timeout: 5_000 }).toBe(seq - 1);
    claude.answer(MESSAGES_PATH, { ...claudeAnswer(PLAIN_SCORE), delayMs: 10_000 });
    const before = claude.received().length;
    connection.send(jetstreamPost(seq, {}, phrase));
    await expect.poll(() => claude.received().length, { timeout: 5_000 }).toBe(before + 1);
    const asked = performance.now();
    listening.stop.abort();
    await listening.done;
    expect(performance.now() - asked).toBeLessThan(5_000);
    expect(await savedCursor()).toBe(seq);
    expect(await findsOf(workspaceId)).toEqual([]);
    // Jetstream sends the post at the cursor again.
    const next = listen(settingsOf());
    const again = await standIn.connection();
    expect(again.query.get('cursor')).toBe(String(seq));
    again.send(jetstreamPost(seq, {}, phrase));
    await expect.poll(() => findsOf(workspaceId), { timeout: 5_000 }).toHaveLength(1);
    next.stop.abort();
    await next.done;
  });
});
