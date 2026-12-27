import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeKeyRefused, ClaudeLimited, ClaudeTooSlow, ClaudeUnavailable } from '../ai/claude.js';
import { STANDARD_MODELS } from '../ai/models.js';
import { EXAMPLES_LIMIT, type RatedExample, type Score } from '../ai/score.js';
import { saveBusiness } from '../business.js';
import { joinCommunities } from '../communities.js';
import { communities, expiredFinds, findRatings, finds, findScores, searches, workspaceFinds, workspaces } from '../db/schema.js';
import { answerScores, claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from '../testing/claude-stand-in.js';
import { impatient, TOO_SLOW_MS } from '../testing/impatient.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { whileHeld } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type Received, type SearchStandIn } from '../testing/search-stand-in.js';
import type { Language } from '../../search/languages.js';
import { findLink } from './plan.js';
import { deliver, type Recipient } from './runs.js';
import { rateFind, scoreFound, SCORES_AT_A_TIME, SCORING_AT_ONCE, type FoundPost, type ScoredFind } from './scoring.js';

const { db, pool } = appConnection();
let claude: SearchStandIn;
beforeAll(async () => {
  claude = await startSearchStandIn();
});
beforeEach(() => answerScores(claude));
afterAll(async () => {
  await claude.close();
  await pool.end();
});

const NOW = new Date('2026-12-22T12:00:00.000Z');
const newSearch = async (workspaceId: string) =>
  (await db.insert(searches).values({ workspaceId, name: 'Pools', offer: 'Custom pools in Austin', phrases: ['need a pool builder'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: NOW }).returning({ id: searches.id }))[0]!.id;
const newRecipient = async (overrides: Partial<Recipient> = {}, offer: string | null = 'Custom pools in Austin'): Promise<Recipient> => {
  const { id: workspaceId } = await newWorkspace(db);
  return { workspaceId, searchId: await newSearch(workspaceId), alongside: [], asks: { language: 'en', sells: 'service', offer, audience: null, painPoints: null, charges: 'job', minBudgets: null, phrases: ['need a pool builder'], examples: null }, charged: false, claudeKey: `claude-${workspaceId}`, ownClaudeKey: false, scoredBy: STANDARD_MODELS.reading, ...overrides };
};
const newPost = (overrides: Partial<FoundPost> = {}): FoundPost => ({ url: `https://www.reddit.com/r/pools/comments/${randomUUID()}/`, title: 'Need a pool', snippet: 'Who can build one?', published: null, site: 'reddit', ...overrides });
/** Scores the posts, and returns the finds it was handed to store, by group, with what came of the rest. */
const scoring = async (posts: FoundPost[], recipients: Recipient[], logs = captureLogs(), groups: ScoredFind[][] = [], startedAt = new Date()) => {
  const store = async (group: readonly ScoredFind[]) => {
    groups.push([...group]);
    return { stored: group.length, given: group.flatMap(find => find.scores).length, expired: 0 };
  };
  const scored = await scoreFound(db, { logger: logs.logger, signal: new AbortController().signal, claude: claude.origin, now: new Date(), startedAt, store }, posts, recipients);
  return { ...scored, finds: groups.flat(), groups };
};
const run = (posts: FoundPost[], recipients: Recipient[], logs = captureLogs()) => ({ logs, done: scoring(posts, recipients, logs) });
/** How many calls since `before` were made on the workspace's key; calls another test gave up on may still arrive. */
const callsOn = (recipient: Recipient, before: number) => claude.received().slice(before).filter(request => keyOf(request) === recipient.claudeKey).length;
const keyOf = (request: Received) => String(request.headers.authorization).replace('Bearer ', '');
const refusedKey = { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid key' } } };
const noModel = { status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'model: claude-haiku-5-5' } } };
const down = { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
const limitedKey = { ...down, status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } } };
const scoredFind = (post: FoundPost, scores: ScoredFind['scores']): ScoredFind => {
  const { snippet: _snippet, ...kept } = post;
  return { ...kept, urlHash: findLink(post.url).urlHash, scores };
};
const { inLanguage: _inLanguage, ...PLAIN } = PLAIN_SCORE;
/** `PLAIN_SCORE` as it is kept. */
const KEPT_SCORE: Score = { ...PLAIN, budgetAmount: null, budgetUnit: null, budgetCurrency: null };
const give = (recipient: Recipient, post: FoundPost, score: Score = KEPT_SCORE) => deliver(db, captureLogs().logger, [scoredFind(post, [{ recipient, inLanguage: true, score }])], NOW);
const findIdOf = async (post: FoundPost) => (await db.select({ id: finds.id }).from(finds).where(eq(finds.url, post.url)))[0]!.id;

describe('scoreFound', () => {
  it('scores each post for each workspace by its own search, on its own key and with its own model', async () => {
    const [pools, decks] = [await newRecipient({ scoredBy: { model: 'claude-sonnet-5-6', effort: 'medium' } }, 'Custom pools'), await newRecipient({}, null)];
    claude.respond(MESSAGES_PATH, request => claudeAnswer({ ...PLAIN_SCORE, intent: claudeRequest(request).context.offer === 'Custom pools' ? 90 : 10 }));
    await saveBusiness(db, captureLogs().logger, pools.workspaceId, { industry: 'Pools', services: 'Gunite pools', rates: '$150 an hour', area: 'Austin', portfolio: ['https://pools.example/work'] }, NOW);
    const posts = [newPost({ snippet: 'Call Dave at 512-555-0147' }), newPost({ title: null })];
    const before = claude.received().length;
    const { done, logs } = run(posts, [pools, decks]);
    const scored = await done;
    expect(scored).toMatchObject({ repeated: 0, expired: 0, declined: 0, turnedDown: [] });
    expect(scored.finds.map(find => find.url)).toEqual(posts.map(post => post.url));
    for (const find of scored.finds) {
      expect(find).not.toHaveProperty('snippet');
      expect(new Map(find.scores.map(({ recipient, score }) => [recipient.workspaceId, score.intent]))).toEqual(new Map([[pools.workspaceId, 90], [decks.workspaceId, 10]]));
    }
    const calls = claude.received().slice(before);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const mine = keyOf(call) === pools.claudeKey;
      expect(claudeRequest(call)).toMatchObject(mine ? { model: 'claude-sonnet-5-6', output_config: { effort: 'medium' } } : { model: 'claude-haiku-5-5', output_config: { effort: 'low' } });
      expect(claudeRequest(call).context).toEqual({ offer: mine ? 'Custom pools' : null, audience: null, painPoints: null, business: mine ? { industry: 'Pools', services: 'Gunite pools', rates: '$150 an hour', area: 'Austin' } : null, phrases: ['need a pool builder'], examples: [] });
    }
    expect(calls.map(call => claudeRequest(call).input).filter(input => input.title === null)).toHaveLength(2);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Finds scored', posts: 2, scored: 4, stored: 2, given: 4 }));
    const told = logs.lines().filter(line => line.msg === 'Post scored').map(({ workspaceId, searchId, site, urlHash, given }) => ({ workspaceId, searchId, site, urlHash, given }));
    const expected = posts.flatMap(({ url }) => [[pools, 90] as const, [decks, 10] as const].map(([{ workspaceId, searchId }, given]) => ({ workspaceId, searchId, site: 'reddit', urlHash: findLink(url).urlHash, given })));
    expect(told).toHaveLength(expected.length);
    expect(told).toEqual(expect.arrayContaining(expected));
    for (const secret of ['555-0147', pools.claudeKey, decks.claudeKey]) expect(logs.raw()).not.toContain(secret);
  });

  it('scores a link found twice once, and never one that expired or that every workspace already has', async () => {
    const [first, second] = [await newRecipient(), await newRecipient()];
    const [fresh, expired, held, half] = [newPost(), newPost(), newPost(), newPost()];
    await db.insert(expiredFinds).values({ urlHash: findLink(expired.url).urlHash, expiredAt: NOW });
    for (const [recipient, post] of [[first, held], [second, held], [first, half]] as const) await give(recipient, post);
    const before = claude.received().length;
    const scored = await run([fresh, { ...fresh, title: 'Again' }, expired, held, half], [first, second]).done;
    expect(scored).toMatchObject({ repeated: 1, expired: 1, declined: 0 });
    expect(scored.finds.map(find => [find.url, find.title, find.scores.map(each => each.recipient.workspaceId).sort()])).toEqual([
      [fresh.url, 'Need a pool', [first.workspaceId, second.workspaceId].sort()],
      [half.url, 'Need a pool', [second.workspaceId]]
    ]);
    expect(claude.received()).toHaveLength(before + 3);
  });

  it('leaves out, logged, only the post Claude refuses to score', async () => {
    const recipient = await newRecipient();
    const [bad, good] = [newPost({ title: 'bad' }), newPost()];
    claude.respond(MESSAGES_PATH, request => (claudeRequest(request).input.title === 'bad' ? claudeAnswer('', { stop_reason: 'refusal' }) : claudeAnswer(PLAIN_SCORE)));
    const { done, logs } = run([bad, good], [recipient]);
    const scored = await done;
    expect(scored.declined).toBe(1);
    expect(scored.finds.map(find => find.url)).toEqual([good.url]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Find left out: Claude could not score it', workspaceId: recipient.workspaceId, searchId: recipient.searchId, site: 'reddit', urlHash: findLink(bad.url).urlHash, err: expect.anything() }));
  });

  it('asks about a refused post once for each workspace, and goes on when one was deleted meanwhile', async () => {
    const [stays, gone] = [await newRecipient(), await newRecipient()];
    const [bad, good] = [newPost({ title: 'bad' }), newPost()];
    claude.respond(MESSAGES_PATH, request => (claudeRequest(request).input.title === 'bad' ? claudeAnswer('', { stop_reason: 'refusal' }) : claudeAnswer(PLAIN_SCORE)));
    await db.delete(workspaces).where(eq(workspaces.id, gone.workspaceId));
    expect(await run([bad, good], [stays, gone]).done).toMatchObject({ declined: 2 });
    const [before, joining] = [claude.received().length, await newRecipient()];
    expect(await run([bad], [stays]).done).toMatchObject({ declined: 0, repeated: 0, refused: 1 });
    expect(await run([bad], [stays, joining]).done).toMatchObject({ declined: 1, repeated: 0, refused: 0 });
    expect([callsOn(stays, before), callsOn(joining, before)]).toEqual([0, 1]);
    // Every workspace it was refused for is gone.
    const alone = await newRecipient();
    await db.delete(workspaces).where(eq(workspaces.id, alone.workspaceId));
    expect(await run([bad], [alone]).done).toMatchObject({ declined: 1 });
  });

  it.each([
    ['turns down', refusedKey, 'turnedDown', 'Workspace left out: Claude turned down its own key'],
    ['has no picked model for', noModel, 'noModel', 'Workspace left out: its Claude account does not have its picked model'],
    ['limits', limitedKey, 'limited', 'Workspace left out: Claude limits its own key']
  ] as const)('leaves out of a shared search a workspace whose own key Claude %s, logged once, and scores for the rest', async (_what, answer, reason, message) => {
    const [refused, fine] = [await newRecipient({ ownClaudeKey: true }), await newRecipient()];
    claude.respond(MESSAGES_PATH, request => (keyOf(request) === refused.claudeKey ? answer : claudeAnswer(PLAIN_SCORE)));
    const posts = Array.from({ length: SCORING_AT_ONCE * 3 }, () => newPost());
    const before = claude.received().length;
    const { done, logs } = run(posts, [refused, fine]);
    const scored = await done;
    expect(scored).toMatchObject({ turnedDown: [], noModel: [], limited: [], tooSlow: [], [reason]: [refused.workspaceId], skipped: posts.length });
    expect(scored.finds.map(find => find.scores.map(each => each.recipient.workspaceId))).toEqual(posts.map(() => [fine.workspaceId]));
    expect(logs.lines().filter(line => line.msg === message)).toEqual([expect.objectContaining({ level: 50, workspaceId: refused.workspaceId, searchId: refused.searchId, err: expect.anything() })]);
    // Once a key is turned down, no further call is made on it.
    expect(callsOn(refused, before)).toBeLessThan(SCORING_AT_ONCE);
  });

  it('leaves out of a shared search a workspace whose picked model is too slow, without blaming its key, and scores for the rest', async () => {
    const [slow, fine] = [await newRecipient({ ownClaudeKey: true, scoredBy: { model: 'claude-opus-5-6', effort: 'high' } }), await newRecipient()];
    claude.respond(MESSAGES_PATH, request => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: keyOf(request) === slow.claudeKey ? TOO_SLOW_MS : 0 }));
    const post = newPost();
    const logs = captureLogs();
    const scored = await impatient(() => run([post], [slow, fine], logs).done);
    expect(scored).toMatchObject({ turnedDown: [], limited: [], tooSlow: [slow.workspaceId], skipped: 1 });
    expect(scored.finds.map(find => find.scores.map(each => each.recipient.workspaceId))).toEqual([[fine.workspaceId]]);
    expect(logs.lines().filter(line => String(line.msg).startsWith('Workspace left out'))).toEqual([expect.objectContaining({ level: 50, msg: 'Workspace left out: Claude takes too long with its picked model', workspaceId: slow.workspaceId })]);
  });

  it('fails when Claude is too slow on the app’s key', async () => {
    const recipient = await newRecipient({ scoredBy: { model: 'claude-haiku-5-5', effort: 'high' } });
    claude.respond(MESSAGES_PATH, () => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: TOO_SLOW_MS }));
    await impatient(() => expect(run([newPost()], [recipient]).done).rejects.toBeInstanceOf(ClaudeTooSlow));
  });

  it.each([
    ['the app’s key is turned down', false, refusedKey, ClaudeKeyRefused],
    ['Claude is down, even on a workspace’s own key', true, down, ClaudeUnavailable],
    ['Claude limits the app’s key', false, limitedKey, ClaudeLimited]
  ])('fails, and stops calling, when %s', async (_when, ownClaudeKey, answer, failure) => {
    const recipient = await newRecipient({ ownClaudeKey });
    claude.respond(MESSAGES_PATH, () => answer);
    const before = claude.received().length;
    const { done, logs } = run(Array.from({ length: SCORING_AT_ONCE * 3 }, () => newPost()), [recipient]);
    await expect(done).rejects.toBeInstanceOf(failure);
    expect(callsOn(recipient, before)).toBeLessThanOrEqual(SCORING_AT_ONCE);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Scoring stopped', err: expect.anything() }));
  });

  it('gives up the calls still going once one fails, rather than sending them again', async () => {
    const recipient = await newRecipient();
    claude.respond(MESSAGES_PATH, request => (claudeRequest(request).input.title === 'bad' ? { ...refusedKey, delayMs: 100 } : { ...down, headers: { 'retry-after-ms': '200' } }));
    const before = claude.received().length;
    await expect(run([newPost({ title: 'bad' }), newPost(), newPost()], [recipient]).done).rejects.toBeInstanceOf(ClaudeKeyRefused);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(callsOn(recipient, before)).toBe(3);
  });

  it('never asks again about a post refused before a failure', async () => {
    const recipient = await newRecipient();
    const [bad, ...posts] = Array.from({ length: SCORES_AT_A_TIME + 1 }, (_, n) => newPost({ title: n === 0 ? 'bad' : n < SCORES_AT_A_TIME ? 'good' : 'last' }));
    const answers: Record<string, ReturnType<typeof claudeAnswer>> = { bad: claudeAnswer('', { stop_reason: 'refusal' }), good: claudeAnswer(PLAIN_SCORE) };
    claude.respond(MESSAGES_PATH, request => answers[String(claudeRequest(request).input.title)] ?? down);
    const startedAt = new Date();
    await expect(run([bad!, ...posts], [recipient]).done).rejects.toBeInstanceOf(ClaudeUnavailable);
    const before = claude.received().length;
    expect(await run([bad!], [recipient]).done).toMatchObject({ declined: 0, repeated: 0, refused: 1 });
    // The next attempt of the run it was refused in counts it as its own.
    expect(await scoring([bad!], [recipient], captureLogs(), [], startedAt)).toMatchObject({ declined: 1, repeated: 0, refused: 1 });
    expect(callsOn(recipient, before)).toBe(0);
  });

  it('asks again about a post whose request Claude turned down, as that tells nothing of the post', async () => {
    const recipient = await newRecipient();
    const posts = [newPost(), newPost()];
    claude.respond(MESSAGES_PATH, () => ({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } } }));
    expect(await run(posts, [recipient]).done).toMatchObject({ declined: 2, stored: 0 });
    answerScores(claude);
    expect(await run(posts, [recipient]).done).toMatchObject({ declined: 0, refused: 0, stored: 2 });
  });

  it('hands over what it scored in groups, so a failure loses only its own group', async () => {
    const recipients = [await newRecipient(), await newRecipient()];
    // Each post is scored twice and never split, so a group ends with the post that fills it.
    const posts = Array.from({ length: SCORES_AT_A_TIME + 1 }, (_, n) => newPost({ title: String(n) }));
    const groups: ScoredFind[][] = [];
    const whole = await scoring(posts, recipients, captureLogs(), groups);
    expect(groups.map(group => group.length)).toEqual([SCORES_AT_A_TIME / 2, SCORES_AT_A_TIME / 2, 1]);
    expect(whole).toMatchObject({ stored: posts.length, given: posts.length * 2 });
    claude.respond(MESSAGES_PATH, request => (Number(claudeRequest(request).input.title) >= SCORES_AT_A_TIME / 2 ? down : claudeAnswer(PLAIN_SCORE)));
    const kept: ScoredFind[][] = [];
    await expect(scoring(posts, recipients, captureLogs(), kept)).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(kept.map(group => group.map(find => find.title))).toEqual([posts.slice(0, SCORES_AT_A_TIME / 2).map(post => post.title)]);
  });

  it('scores at most so many posts at once', async () => {
    const recipient = await newRecipient();
    claude.respond(MESSAGES_PATH, () => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: 500 }));
    const before = claude.received().length;
    const { done } = run(Array.from({ length: SCORING_AT_ONCE + 4 }, () => newPost()), [recipient]);
    await expect.poll(() => callsOn(recipient, before), { interval: 5 }).toBe(SCORING_AT_ONCE);
    // The next post waits for one of them to be answered.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(callsOn(recipient, before)).toBe(SCORING_AT_ONCE);
    expect((await done).finds).toHaveLength(SCORING_AT_ONCE + 4);
  });

  it('accounts for every distinct post, whatever Claude does with each', async () => {
    const recipient = await newRecipient();
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom('scored', 'refused', 'expired', 'held', 'twice'), { maxLength: 8 }), async fates => {
        answerScores(claude);
        claude.respond(MESSAGES_PATH, request => (claudeRequest(request).input.title === 'refused' ? claudeAnswer('', { stop_reason: 'refusal' }) : claudeAnswer(PLAIN_SCORE)));
        const posts = fates.map(fate => newPost({ title: fate }));
        for (const post of posts) {
          if (post.title === 'expired') await db.insert(expiredFinds).values({ urlHash: findLink(post.url).urlHash, expiredAt: NOW });
          if (post.title === 'held') await give(recipient, post);
        }
        const count = (...wanted: string[]) => fates.filter(fate => wanted.includes(fate)).length;
        const scored = await run([...posts, ...posts.filter(post => post.title === 'twice')], [recipient]).done;
        expect([scored.finds.length, scored.declined, scored.expired, scored.repeated]).toEqual([count('scored', 'twice'), count('refused'), count('expired'), count('held')]);
      }),
      { numRuns: 15 }
    );
  });
});

describe('deliver', () => {
  it('scores a post again for a search in another language, until one is in the post’s, and gives it as a new find of that search', async () => {
    const english = await newRecipient();
    const inLanguage = async (language: Language): Promise<Recipient> => ({ ...english, searchId: await newSearch(english.workspaceId), asks: { ...english.asks, language } });
    const [spanish, portuguese, laterEnglish] = [await inLanguage('es'), await inLanguage('pt'), await inLanguage('en')];
    const post = newPost();
    claude.respond(MESSAGES_PATH, request => claudeAnswer({ ...PLAIN_SCORE, inLanguage: claudeRequest(request).system.includes('written in Portuguese'), intent: 90 }));
    let lastFound = new Date(0);
    /** Runs a search over the post at a minute of the hour, and tells how many times Claude read it, whether it was given and counts as found anew, and what is kept. */
    const runFor = async (recipient: Recipient, minute: number) => {
      const before = claude.received().length;
      const at = new Date(NOW.getTime() + minute * 60_000);
      const { given } = await scoreFound(db, { logger: captureLogs().logger, signal: new AbortController().signal, claude: claude.origin, now: at, startedAt: at, store: found => deliver(db, captureLogs().logger, found, at) }, [post], [recipient]);
      const kept = await db
        .select({ searchId: workspaceFinds.searchId, foundAt: workspaceFinds.createdAt, notes: workspaceFinds.notes, intent: findScores.intent, notIn: findScores.notIn, scoredAt: findScores.scoredAt })
        .from(findScores)
        .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, findScores.workspaceId), eq(workspaceFinds.findId, findScores.findId)))
        .where(eq(findScores.workspaceId, english.workspaceId));
      const [{ foundAt, ...row }] = kept as [(typeof kept)[number]];
      const newer = foundAt > lastFound;
      lastFound = foundAt;
      return { read: claude.received().length - before, given, newer, kept: row };
    };
    const at = (minute: number) => new Date(NOW.getTime() + minute * 60_000);
    const first = { searchId: english.searchId, notes: null, intent: 0, scoredAt: at(0) };
    expect(await runFor(english, 0)).toEqual({ read: 1, given: 1, newer: true, kept: { ...first, notIn: ['en'] } });
    expect(await runFor(laterEnglish, 1)).toEqual({ read: 0, given: 0, newer: false, kept: { ...first, notIn: ['en'] } });
    expect(await runFor(spanish, 2)).toEqual({ read: 1, given: 0, newer: false, kept: { ...first, notIn: ['en', 'es'] } });
    expect(await runFor(spanish, 3)).toEqual({ read: 0, given: 0, newer: false, kept: { ...first, notIn: ['en', 'es'] } });
    // What the user did with it meanwhile stays.
    await db.update(workspaceFinds).set({ notes: 'Mine' }).where(eq(workspaceFinds.workspaceId, english.workspaceId));
    const found = { searchId: portuguese.searchId, notes: 'Mine', intent: 90, notIn: null, scoredAt: at(4) };
    expect(await runFor(portuguese, 4)).toEqual({ read: 1, given: 1, newer: true, kept: found });
    for (const [minute, recipient] of [[5, english], [6, spanish], [7, portuguese]] as const) expect(await runFor(recipient, minute)).toEqual({ read: 0, given: 0, newer: false, kept: found });
  });

  it('never lets a score that came meanwhile replace one of a search in the post’s language', async () => {
    const recipient = await newRecipient();
    const post = newPost();
    await give(recipient, post);
    const later: Recipient = { ...recipient, asks: { ...recipient.asks, language: 'es' } };
    for (const inLanguage of [true, false]) expect(await deliver(db, captureLogs().logger, [scoredFind(post, [{ recipient: later, inLanguage, score: { ...KEPT_SCORE, intent: 3 } }])], NOW)).toMatchObject({ given: 0 });
    expect(await db.select({ intent: findScores.intent, notIn: findScores.notIn }).from(findScores).where(eq(findScores.workspaceId, recipient.workspaceId))).toEqual([{ intent: KEPT_SCORE.intent, notIn: null }]);
  });

  it('keeps each workspace’s score with its find, and never one that expired or that it got meanwhile', async () => {
    const [first, second] = [await newRecipient(), await newRecipient()];
    const [post, expired] = [newPost({ published: { at: NOW, precision: 'time' } }), newPost()];
    await db.insert(expiredFinds).values({ urlHash: findLink(expired.url).urlHash, expiredAt: NOW });
    const mine: Score = { type: 'gig', intent: 71, summary: 'Wants a pool.', location: 'Austin', budget: '$50,000', budgetAmount: null, budgetUnit: null, budgetCurrency: null };
    expect(await deliver(db, captureLogs().logger, [scoredFind(post, [{ recipient: first, inLanguage: true, score: mine }, { recipient: second, inLanguage: true, score: KEPT_SCORE }]), scoredFind(expired, [{ recipient: first, inLanguage: true, score: mine }])], NOW)).toEqual({ stored: 1, given: 2, expired: 1 });
    expect(await give(first, post, { ...mine, intent: 1 })).toEqual({ stored: 1, given: 0, expired: 0 });
    const findId = await findIdOf(post);
    expect(await db.select().from(findScores).where(eq(findScores.workspaceId, first.workspaceId))).toEqual([{ workspaceId: first.workspaceId, findId, ...mine, notIn: null, scoredAt: NOW }]);
    expect(await db.select().from(findScores).where(eq(findScores.workspaceId, second.workspaceId))).toEqual([{ workspaceId: second.workspaceId, findId, ...KEPT_SCORE, notIn: null, scoredAt: NOW }]);
    expect(await rateFind(db, captureLogs().logger, first.workspaceId, { searchId: first.searchId, findId, relevant: true }, NOW)).toBe(true);
    // A score and its rating go with their workspace's find.
    await db.delete(workspaceFinds).where(and(eq(workspaceFinds.workspaceId, first.workspaceId), eq(workspaceFinds.findId, findId)));
    expect(await db.select().from(findScores).where(eq(findScores.workspaceId, first.workspaceId))).toEqual([]);
    expect(await db.select().from(findRatings).where(eq(findRatings.workspaceId, first.workspaceId))).toEqual([]);
  });
});

describe('rateFind', () => {
  const rate = (workspaceId: string, searchId: string, findId: string, relevant: boolean, at = NOW, logs = captureLogs()) => rateFind(db, logs.logger, workspaceId, { searchId, findId, relevant }, at);

  it('has the search’s later posts scored by its latest marks, newest first', async () => {
    const recipient = await newRecipient();
    const count = EXAMPLES_LIMIT + 2;
    for (let n = 0; n < count; n += 1) {
      const post = newPost({ title: `Post ${n}` });
      await give(recipient, post, { ...KEPT_SCORE, summary: `Summary ${n}` });
      expect(await rate(recipient.workspaceId, recipient.searchId, await findIdOf(post), false, new Date(NOW.getTime() + n))).toBe(true);
      // The user changes their mind about the last one.
      if (n === count - 1) await rate(recipient.workspaceId, recipient.searchId, await findIdOf(post), true, new Date(NOW.getTime() + count));
    }
    await run([newPost()], [recipient]).done;
    const { examples } = claudeRequest(claude.received().at(-1)!).context;
    expect(examples).toEqual(Array.from({ length: EXAMPLES_LIMIT }, (_, n) => ({ title: `Post ${count - 1 - n}`, summary: `Summary ${count - 1 - n}`, relevant: n === 0 })));
  });

  it('has them scored by the marks of its previews too, after the later ones and up to the limit', async () => {
    const previewed: RatedExample[] = Array.from({ length: EXAMPLES_LIMIT }, (_, n) => ({ title: null, summary: `Previewed ${n}`, relevant: n % 2 === 0 }));
    const recipient = await newRecipient({ asks: { language: 'en', sells: 'service', offer: null, audience: null, painPoints: null, charges: 'job', minBudgets: null, phrases: [], examples: previewed } });
    const examplesSent = async () => {
      await run([newPost()], [recipient]).done;
      return claudeRequest(claude.received().at(-1)!).context.examples;
    };
    expect(await examplesSent()).toEqual(previewed);
    const post = newPost();
    await give(recipient, post, { ...KEPT_SCORE, summary: 'Later' });
    await rate(recipient.workspaceId, recipient.searchId, await findIdOf(post), true);
    expect(await examplesSent()).toEqual([{ title: 'Need a pool', summary: 'Later', relevant: true }, ...previewed.slice(0, -1)]);
  });

  it('has a search’s posts scored by its own marks alone, on its own workspace’s summaries', async () => {
    const [mine, other] = [await newRecipient(), await newRecipient()];
    const sibling: Recipient = { ...mine, searchId: await newSearch(mine.workspaceId) };
    const [shared, own] = [newPost({ title: 'Shared' }), newPost({ title: 'Own' })];
    await give(mine, shared, { ...KEPT_SCORE, summary: 'Mine' });
    await give(other, shared, { ...KEPT_SCORE, summary: 'Theirs' });
    await give(mine, own, { ...KEPT_SCORE, summary: 'Sibling' });
    await rate(mine.workspaceId, mine.searchId, await findIdOf(shared), true);
    await rate(other.workspaceId, other.searchId, await findIdOf(shared), false, new Date(NOW.getTime() + 1));
    await rate(mine.workspaceId, sibling.searchId, await findIdOf(own), false, new Date(NOW.getTime() + 2));
    for (const [recipient, examples] of [
      [mine, [{ title: 'Shared', summary: 'Mine', relevant: true }]],
      [other, [{ title: 'Shared', summary: 'Theirs', relevant: false }]],
      [sibling, [{ title: 'Own', summary: 'Sibling', relevant: false }]]
    ] as const) {
      await run([newPost()], [recipient]).done;
      expect(claudeRequest(claude.received().at(-1)!).context.examples).toEqual(examples);
    }
  });

  it('rates nothing for another workspace’s search or find, or a find with no score', async () => {
    const [mine, other] = [await newRecipient(), await newRecipient()];
    const [post, theirs, unscored] = [newPost(), newPost(), newPost()];
    await give(mine, post);
    await give(other, theirs);
    await deliver(db, captureLogs().logger, [scoredFind(unscored, [])], NOW);
    await db.insert(workspaceFinds).values({ workspaceId: mine.workspaceId, findId: await findIdOf(unscored) });
    for (const [workspaceId, searchId, found] of [
      [mine.workspaceId, other.searchId, post],
      [mine.workspaceId, mine.searchId, theirs],
      [other.workspaceId, mine.searchId, post],
      [mine.workspaceId, mine.searchId, unscored]
    ] as const) {
      const logs = captureLogs();
      expect(await rate(workspaceId, searchId, await findIdOf(found), true, NOW, logs)).toBe(false);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Find not rated: the workspace has no such search or find', workspaceId }));
    }
    for (const { searchId } of [mine, other]) expect(await db.select().from(findRatings).where(eq(findRatings.searchId, searchId))).toEqual([]);
  });

  it('cannot be stored for another workspace’s search, and goes with its own', async () => {
    const [mine, other] = [await newRecipient(), await newRecipient()];
    const post = newPost();
    await give(mine, post);
    const rating = { workspaceId: mine.workspaceId, findId: await findIdOf(post), relevant: true, ratedAt: NOW };
    await expect(db.insert(findRatings).values({ ...rating, searchId: other.searchId })).rejects.toMatchObject({ cause: { constraint: 'find_ratings_search_fk' } });
    await db.insert(findRatings).values({ ...rating, searchId: mine.searchId });
    await db.delete(searches).where(eq(searches.id, mine.searchId));
    expect(await db.select().from(findRatings).where(eq(findRatings.workspaceId, mine.workspaceId))).toEqual([]);
  });

  it('gives each find with the community it is in, one for each workspace, and adds none for a find that expired', async () => {
    const [first, second] = [await newRecipient(), await newRecipient()];
    const posts = [newPost(), newPost({ url: `https://old.reddit.com/r/Pools/comments/${randomUUID()}` }), newPost({ url: `https://x.com/ana/status/${randomUUID()}`, site: 'x' }), newPost({ url: `https://mastodon.example/@ana/${randomUUID()}`, site: 'mastodon' }), newPost({ url: `https://www.upwork.com/jobs/${randomUUID()}`, site: 'upwork' })];
    const keys = ['reddit.com/r/pools', 'reddit.com/r/pools', 'x.com', 'mastodon.example', null];
    const expired = newPost({ url: `https://www.quora.com/${randomUUID()}`, site: 'forums' });
    await db.insert(expiredFinds).values({ urlHash: findLink(expired.url).urlHash, expiredAt: NOW });
    const scores = [first, second].map(recipient => ({ recipient, inLanguage: true, score: KEPT_SCORE }));
    const logs = captureLogs();
    await deliver(db, logs.logger, [...posts, expired].map(post => scoredFind(post, scores)), NOW);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Communities joined', workspaceIds: expect.arrayContaining([first.workspaceId, second.workspaceId]), joined: 6 }));
    for (const { workspaceId } of [first, second]) {
      const given = await db.select({ url: finds.url, of: communities.workspaceId, key: communities.key }).from(workspaceFinds).innerJoin(finds, eq(finds.id, workspaceFinds.findId)).leftJoin(communities, eq(communities.id, workspaceFinds.communityId)).where(eq(workspaceFinds.workspaceId, workspaceId));
      expect(new Map(given.map(({ url, of, key }) => [url, [of, key]]))).toEqual(new Map(posts.map(({ url }, at) => [url, [keys[at] === null ? null : workspaceId, keys[at]]])));
      expect((await db.select({ key: communities.key, ratio: communities.ratio }).from(communities).where(eq(communities.workspaceId, workspaceId)).orderBy(communities.key))).toEqual([{ key: 'mastodon.example', ratio: 5 }, { key: 'reddit.com/r/pools', ratio: 9 }, { key: 'x.com', ratio: 5 }]);
    }
  });

  it('says so rather than leave out a community that was not joined', async () => {
    const { workspaceId } = await newRecipient();
    const post = { url: 'https://x.com/ana/status/1', site: 'x' };
    const communityIn = await joinCommunities(db, captureLogs().logger, [{ ...post, workspaceIds: [] }]);
    expect(() => communityIn(workspaceId, post)).toThrow(`Community x.com of workspace ${workspaceId} was not joined`);
  });

  it('adds the same communities as another run at once, whatever order each found them in', async () => {
    const { workspaceId } = await newRecipient();
    const waiting = appConnection('clientsearch-communities-waiter');
    try {
      const inOrder = (...groups: string[]) => groups.map(group => ({ url: `https://www.reddit.com/r/${group}/`, site: 'reddit', workspaceIds: [workspaceId] }));
      const later = () => joinCommunities(waiting.db, captureLogs().logger, inOrder('spas', 'pools'));
      const communityIn = await whileHeld(db, { first: tx => joinCommunities(tx, captureLogs().logger, inOrder('pools')), waiter: 'clientsearch-communities-waiter', table: communities, later, then: tx => joinCommunities(tx, captureLogs().logger, inOrder('spas')) });
      const rows = await db.select().from(communities).where(eq(communities.workspaceId, workspaceId)).orderBy(communities.key);
      expect(rows.map(({ key }) => key)).toEqual(['reddit.com/r/pools', 'reddit.com/r/spas']);
      expect(inOrder('pools', 'spas').map(post => communityIn(workspaceId, post))).toEqual(rows.map(({ id }) => id));
    } finally {
      await waiting.pool.end();
    }
  });
});
