import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ANSWER_TRIES, ClaudeDeclined, ClaudeKeyRefused, ClaudeUnavailable } from './ai/claude.js';
import { REPLY_LIMIT } from './ai/reply.js';
import { saveModels } from './ai/models.js';
import { ASSISTANT_TIMEOUT_MS, draftFor, dropLostReplies, painPointsFor, REPLY_LOST_MS, replyIdea, type AssistantContext, type ReplyIdea } from './assistant.js';
import { saveBusiness } from './business.js';
import { creditEntries, finds, findScores, replyIdeas, searches, workspaceFinds, workspaces } from './db/schema.js';
import { jobHandlers } from './jobs/kinds.js';
import { saveProviderKey, type KeySettings } from './providers/keys.js';
import { creditBalance } from './billing/credits.js';
import { OFFER_LIMIT } from './runner/searches.js';
import { SEARCH_ENDPOINTS } from './search/adapter.js';
import { SOURCE_ENDPOINTS } from './sources/source.js';
import type { Language } from '../search/languages.js';
import type { ChargeKind, OfferKind } from '../search/offers.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, rulesMistold } from './testing/claude-stand-in.js';
import { connectionCutAfter } from './testing/cut-connection.js';
import { appConnection } from './testing/database.js';
import { NO_EMAILS } from './testing/alerts.js';
import { newFind, newWorkspace } from './testing/finds.js';
import { sessionsWaitingForLock } from './testing/locks.js';
import { captureLogs, type CapturedLogs } from './testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from './testing/search-stand-in.js';

const { db, pool } = appConnection();
let claude: SearchStandIn;
beforeAll(async () => {
  claude = await startSearchStandIn();
});
afterAll(async () => {
  await claude.close();
  await pool.end();
});

const NOW = new Date('2026-12-22T15:00:00.000Z');
const sealKey = randomBytes(32);
const keysOf = (mode: KeySettings['mode'], apiKey = 'claude-app'): KeySettings => ({ mode, appKeys: mode === 'hosted' ? { anthropic: { apiKey } } : {}, sealKey });
const contextOf = (overrides: Partial<AssistantContext> = {}, logs: CapturedLogs = captureLogs()): AssistantContext => ({ db, logger: logs.logger, keys: keysOf('hosted'), claude: claude.origin, timeoutMs: ASSISTANT_TIMEOUT_MS, signal: new AbortController().signal, clock: () => NOW, ...overrides });
const down = { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
const REPLY = 'Ask each builder who pulls the permit. I build pools and am glad to look at the plans.';
const POOLS = { offer: 'Custom pools', audience: 'Homeowners', painPoints: ['no builder calls back'], sells: 'service', charges: 'job', language: 'en' } as const;
const answerReply = (reply = REPLY) => claude.answer(MESSAGES_PATH, claudeAnswer({ reply }));

/** A workspace with credits and a scored find of its search. */
async function scoredFind(credits = 5, given: { workspaceId?: string; findId?: string; offer?: string; sells?: OfferKind; charges?: ChargeKind; language?: Language } = {}) {
  const workspaceId = given.workspaceId ?? (await newWorkspace(db)).id;
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  const [search] = await db.insert(searches).values({ workspaceId, name: 'Pools', offer: given.offer ?? 'Custom pools by John Smith', sells: given.sells, charges: given.charges, language: given.language, phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: NOW }).returning({ id: searches.id });
  const findId = given.findId ?? (await newFind(db)).id;
  await db.insert(workspaceFinds).values({ workspaceId, findId, searchId: search!.id });
  await db.insert(findScores).values({ workspaceId, findId, type: 'request', intent: 90, summary: 'Wants a pool, call 512-555-0147.', location: 'Austin, Texas', budget: '$50,000', scoredAt: NOW });
  return { workspaceId, findId, searchId: search!.id };
}
const ideaOf = async (workspaceId: string, findId: string) => (await db.select().from(replyIdeas).where(and(eq(replyIdeas.workspaceId, workspaceId), eq(replyIdeas.findId, findId))))[0];

/** Asks for a reply that Claude takes a while to give, and waits until Claude has the call. */
async function askedSlowly(overrides: Partial<AssistantContext>, workspaceId: string, findId: string, delayMs = 500, logs = captureLogs(), answer = claudeAnswer({ reply: REPLY })) {
  const before = claude.received().length;
  claude.answer(MESSAGES_PATH, { ...answer, delayMs });
  const asked = replyIdea(contextOf(overrides, logs), workspaceId, findId);
  // It is awaited by the test, which may do so only after it has failed.
  asked.catch(() => undefined);
  await vi.waitFor(() => expect(claude.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
  return { answer: asked };
}

async function expectNothingTaken(workspaceId: string, findId: string, balance: number) {
  expect(await creditBalance(db, workspaceId)).toBe(balance);
  expect(await ideaOf(workspaceId, findId)).toBeUndefined();
}

describe('replyIdea', () => {
  it('writes a reply from the find as it is stored for one credit, and gives the same one again for none', async () => {
    const { workspaceId, findId } = await scoredFind();
    answerReply();
    const before = claude.received().length;
    const logs = captureLogs();
    const writtenAt = new Date(NOW.getTime() + 4_000);
    const clock = vi.fn(() => writtenAt).mockReturnValueOnce(NOW);
    expect(await replyIdea(contextOf({ clock }, logs), workspaceId, findId)).toEqual({ text: REPLY });
    const [call] = claude.received().slice(before);
    expect(call!.headers.authorization).toBe('Bearer claude-app');
    expect(claudeRequest(call!)).toMatchObject({
      model: 'claude-sonnet-5-6',
      output_config: { effort: 'low' },
      context: { offer: 'Custom pools by [name]' },
      input: { title: 'Need a pool builder', summary: 'Wants a pool, call [phone].', type: 'request', location: 'The work is in Austin, Texas', budget: '$50,000' }
    });
    expect(await replyIdea(contextOf({ clock: () => new Date(NOW.getTime() + 1) }), workspaceId, findId)).toEqual({ text: REPLY });
    expect(claude.received()).toHaveLength(before + 1);
    expect(await creditBalance(db, workspaceId)).toBe(4);
    const [charge] = await db.select({ id: creditEntries.id, amount: creditEntries.amount, createdAt: creditEntries.createdAt }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, 'reply idea')));
    expect(charge).toMatchObject({ amount: -1, createdAt: NOW });
    expect(await ideaOf(workspaceId, findId)).toEqual({ workspaceId, findId, text: REPLY, startedAt: NOW, writtenAt, chargeId: charge!.id });
    expect(logs.raw()).not.toMatch(/permit|Wants a pool/);
  });

  it('takes contact details and names out of the title, place and budget too', async () => {
    const { workspaceId, findId } = await scoredFind();
    await db.update(finds).set({ title: 'Need a pool, ask for Maria Silva' }).where(eq(finds.id, findId));
    await db.update(findScores).set({ location: 'Austin, Texas, call 512-555-0147', budget: '$50,000, quotes to maria@pools.com' }).where(eq(findScores.findId, findId));
    answerReply();
    await replyIdea(contextOf(), workspaceId, findId);
    expect(claudeRequest(claude.received().at(-1)!).input).toMatchObject({ title: 'Need a pool, ask for [name]', location: 'The work is in Austin, Texas, call [phone]', budget: '$50,000, quotes to [email]' });
  });

  it('writes for a product or a service, as the search that found the post sells', async () => {
    const toldFor = async (sells: OfferKind) => {
      const { workspaceId, findId } = await scoredFind(5, { sells });
      answerReply();
      await replyIdea(contextOf(), workspaceId, findId);
      const { system, input } = claudeRequest(claude.received().at(-1)!);
      return { system, location: input.location };
    };
    const rules = {
      product: ['someone who sells a product.', 'what would solve it', 'the seller makes or sells a product for this', 'which part of the work the product does', 'features the offer does not name'],
      service: ['someone who sells a service.', 'decides the work', 'the seller does this work', 'offer to show past work', 'a short answer to the listing', 'past clients']
    };
    expect(await rulesMistold(async sells => (await toldFor(sells)).system, rules)).toEqual([]);
    expect([(await toldFor('product')).location, (await toldFor('service')).location]).toEqual(['The writer is in Austin, Texas', 'The work is in Austin, Texas']);
  });

  it('may say the build is free with a monthly plan, for a search that charges so', async () => {
    const toldFor = async (charges?: ChargeKind) => {
      const { workspaceId, findId } = await scoredFind(5, { charges });
      answerReply();
      await replyIdea(contextOf(), workspaceId, findId);
      return claudeRequest(claude.received().at(-1)!).system;
    };
    expect(await toldFor('free_build')).toMatch(/build is free with a monthly plan/);
    for (const charges of ['job', 'monthly', undefined] as const) expect(await toldFor(charges)).not.toMatch(/build is free/);
  });

  it('writes to a post with no title in the language its search looks for', async () => {
    const toldFor = async (language: Language) => {
      const { workspaceId, findId } = await scoredFind(5, { language });
      answerReply();
      await replyIdea(contextOf(), workspaceId, findId);
      return claudeRequest(claude.received().at(-1)!).system;
    };
    for (const [language, name] of [['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese']] as const) expect(await toldFor(language)).toContain(`in the language of the title, or in ${name} when there is none`);
  });

  it('writes by the workspace’s own business, saying only whether it has past work to show', async () => {
    const [mine, other] = [await scoredFind(), await scoredFind()];
    const business = { industry: 'Pools', services: 'Gunite pools, call 512-555-0147', rates: '$150 an hour', area: 'Austin', portfolio: ['https://pools.example/work'] };
    await saveBusiness(db, captureLogs().logger, mine.workspaceId, business, NOW);
    await saveBusiness(db, captureLogs().logger, other.workspaceId, { ...business, industry: 'Decks', services: 'Decks', area: null, portfolio: [] }, NOW);
    for (const [{ workspaceId, findId }, expected] of [
      [mine, { industry: 'Pools', services: 'Gunite pools, call [phone]', area: 'Austin', hasPastWork: true }],
      [other, { industry: 'Decks', services: 'Decks', area: null, hasPastWork: false }]
    ] as const) {
      answerReply();
      const logs = captureLogs();
      await replyIdea(contextOf({}, logs), workspaceId, findId);
      expect(claudeRequest(claude.received().at(-1)!).context.business).toEqual(expected);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Business profile read', workspaceId, found: true }));
    }
  });

  it('writes and drafts with the model and effort its workspace chose for its own key, and with the standard ones until it chooses and on the app’s key', async () => {
    const { workspaceId } = await scoredFind();
    const other = (await newWorkspace(db)).id;
    for (const id of [workspaceId, other]) await saveProviderKey(db, captureLogs().logger, sealKey, id, 'anthropic', { apiKey: 'claude-own' }, NOW);
    /** The models a reply idea and a draft are asked of, on the app's key or the workspace's own. */
    const asked = async (id: string, mode: KeySettings['mode']) => {
      const { findId } = await scoredFind(5, { workspaceId: id });
      const before = claude.received().length;
      answerReply();
      await replyIdea(contextOf({ keys: keysOf(mode) }), id, findId);
      claude.answer(MESSAGES_PATH, claudeAnswer({ phrases: Array.from({ length: 10 }, (_, n) => `need pool ${String.fromCharCode(97 + n)}`), exclusions: ['for hire'] }));
      await draftFor(contextOf({ keys: keysOf(mode) }), id, POOLS);
      return claude.received().slice(before).map(call => [claudeRequest(call).model, claudeRequest(call).output_config.effort]);
    };
    const [standard, chosen] = [['claude-sonnet-5-6', 'low'], ['claude-opus-5-6', 'high']];
    expect(await asked(workspaceId, 'self-hosted')).toEqual([standard, standard]);
    await saveModels(db, captureLogs().logger, workspaceId, { reading: { model: 'claude-haiku-5-5', effort: 'medium' }, writing: { model: 'claude-opus-5-6', effort: 'high' } });
    expect(await asked(workspaceId, 'self-hosted')).toEqual([chosen, chosen]);
    expect(await asked(workspaceId, 'hosted')).toEqual([standard, standard]);
    expect(await asked(other, 'self-hosted')).toEqual([standard, standard]);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    expect(await asked(workspaceId, 'hosted')).toEqual([chosen, chosen]);
  });

  it('refuses to wait for Claude for as long as a reply counts as lost', async () => {
    const { workspaceId, findId } = await scoredFind();
    const before = claude.received().length;
    await expect(replyIdea(contextOf({ timeoutMs: REPLY_LOST_MS }), workspaceId, findId)).rejects.toThrow(RangeError);
    expect(claude.received()).toHaveLength(before);
    await expectNothingTaken(workspaceId, findId, 5);
  });

  it('takes no credits on a workspace’s own key, on the lifetime plan and on a self-hosted server', async () => {
    for (const mode of ['hosted', 'self-hosted'] as const) {
      const { workspaceId, findId } = await scoredFind(0);
      if (mode === 'hosted') await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
      const apiKey = `own-${workspaceId}`;
      await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, 'anthropic', { apiKey }, NOW);
      answerReply();
      expect(await replyIdea(contextOf({ keys: keysOf(mode) }), workspaceId, findId)).toEqual({ text: REPLY });
      expect(claude.received().at(-1)!.headers.authorization).toBe(`Bearer ${apiKey}`);
      expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toEqual([]);
      expect(await ideaOf(workspaceId, findId)).toMatchObject({ text: REPLY, chargeId: null });
    }
  });

  it('asks Claude for nothing without the find, a key or a credit', async () => {
    const [mine, other, broke] = [await scoredFind(), await scoredFind(), await scoredFind(0)];
    const before = claude.received().length;
    expect(await replyIdea(contextOf(), mine.workspaceId, other.findId)).toBe('missing');
    const logs = captureLogs();
    expect(await replyIdea(contextOf({ keys: { ...keysOf('hosted'), appKeys: {} } }, logs), mine.workspaceId, mine.findId)).toBe('no-key');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude not asked: the workspace has no Claude key', workspaceId: mine.workspaceId }));
    expect(await replyIdea(contextOf(), broke.workspaceId, broke.findId)).toBe('no-credits');
    expect(claude.received()).toHaveLength(before);
    for (const { workspaceId, findId } of [mine, other, broke]) expect(await ideaOf(workspaceId, findId)).toBeUndefined();
    expect(await creditBalance(db, mine.workspaceId)).toBe(5);
  });

  it('gives a reply it kept to a workspace that has no credits or key left', async () => {
    const { workspaceId, findId } = await scoredFind(1);
    answerReply();
    await replyIdea(contextOf(), workspaceId, findId);
    expect(await replyIdea(contextOf({ keys: { ...keysOf('hosted'), appKeys: {} } }), workspaceId, findId)).toEqual({ text: REPLY });
  });

  it('keeps apart the replies, offers and credits of two workspaces with the same find', async () => {
    const mine = await scoredFind();
    const other = await scoredFind(5, { findId: mine.findId, offer: 'Pool cleaning' });
    answerReply('Mine.');
    answerReply('Theirs.');
    for (const [{ workspaceId, findId }, text, offer] of [[mine, 'Mine.', 'Custom pools by [name]'], [other, 'Theirs.', 'Pool cleaning']] as const) {
      expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text });
      expect(claudeRequest(claude.received().at(-1)!).context).toEqual({ offer, business: null });
      expect(await creditBalance(db, workspaceId)).toBe(4);
    }
    expect(await ideaOf(mine.workspaceId, mine.findId)).toMatchObject({ text: 'Mine.' });
  });

  it.each([
    ['is down', down, ClaudeUnavailable],
    ['turns down the key', { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid key' } } }, ClaudeKeyRefused]
  ])('gives the credit back when Claude %s, and writes one on a later ask', async (_what, answer, failure) => {
    const { workspaceId, findId } = await scoredFind(1);
    claude.answer(MESSAGES_PATH, answer);
    const logs = captureLogs();
    await expect(replyIdea(contextOf({}, logs), workspaceId, findId)).rejects.toBeInstanceOf(failure);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Reply idea not written', workspaceId, findId, err: expect.anything() }));
    await expectNothingTaken(workspaceId, findId, 1);
    answerReply();
    expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text: REPLY });
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('gives the credit back when the caller stops it, and when Claude takes too long', async () => {
    for (const stopped of [true, false]) {
      const { workspaceId, findId } = await scoredFind();
      const caller = new AbortController();
      const asked = await askedSlowly({ signal: caller.signal, timeoutMs: stopped ? 60_000 : 300 }, workspaceId, findId, 5_000);
      if (stopped) caller.abort(new Error('the user left'));
      const failure = await asked.answer.then(() => null, (err: unknown) => err);
      expect(failure instanceof ClaudeUnavailable).toBe(!stopped);
      expect(failure).toBeInstanceOf(Error);
      await expectNothingTaken(workspaceId, findId, 5);
    }
  });

  it('writes one reply on one credit when it is asked again while it is written', async () => {
    const { workspaceId, findId } = await scoredFind();
    const before = claude.received().length;
    const first = await askedSlowly({}, workspaceId, findId);
    expect(await replyIdea(contextOf({ clock: () => new Date(NOW.getTime() + REPLY_LOST_MS - 1) }), workspaceId, findId)).toBe('writing');
    expect(await first.answer).toEqual({ text: REPLY });
    expect(claude.received()).toHaveLength(before + 1);
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });

  it('never spends one credit on two finds asked for at once', async () => {
    const { workspaceId, findId } = await scoredFind(1);
    const second = await scoredFind(0, { workspaceId });
    answerReply();
    const own = appConnection('assistant-race');
    try {
      let asked!: Promise<ReplyIdea[]>;
      await db.transaction(async tx => {
        await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
        asked = Promise.all([findId, second.findId].map(each => replyIdea(contextOf({ db: own.db }), workspaceId, each)));
        await expect.poll(() => sessionsWaitingForLock(db, 'assistant-race', workspaces), { timeout: 5_000 }).toBe(2);
      });
      const answers = await asked;
      expect(answers).toContainEqual({ text: REPLY });
      expect(answers).toContain('no-credits');
      expect(await creditBalance(db, workspaceId)).toBe(0);
    } finally {
      await own.pool.end();
    }
  });

  it('starts a lost reply again on the credit it gives back, which a late failure of the first never touches', async () => {
    const { workspaceId, findId } = await scoredFind(1);
    const caller = new AbortController();
    const first = await askedSlowly({ signal: caller.signal }, workspaceId, findId, 5_000);
    const later = new Date(NOW.getTime() + REPLY_LOST_MS);
    const logs = captureLogs();
    const second = await askedSlowly({ clock: () => later }, workspaceId, findId, 1_000, logs);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Reply idea was lost while it was written; it is written again', findId }));
    caller.abort(new Error('the user left'));
    await expect(first.answer).rejects.toThrow();
    expect(await second.answer).toEqual({ text: REPLY });
    expect(await ideaOf(workspaceId, findId)).toMatchObject({ text: REPLY, startedAt: later });
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('starts a lost reply again while the worker gives its credit back, without either blocking the other', async () => {
    const { workspaceId, findId } = await scoredFind();
    const [hold] = await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: 'reply idea hold', createdAt: NOW }).returning({ id: creditEntries.id });
    await db.insert(replyIdeas).values({ workspaceId, findId, startedAt: NOW, chargeId: hold!.id });
    const [asker, worker] = [appConnection('assistant-reclaim-ask'), appConnection('assistant-reclaim-worker')];
    const later = new Date(NOW.getTime() + REPLY_LOST_MS);
    answerReply();
    try {
      // Both wait for the row this transaction holds, the ask first.
      const both = await db.transaction(async tx => {
        await tx.select().from(replyIdeas).where(eq(replyIdeas.findId, findId)).for('update');
        const asked = replyIdea(contextOf({ db: asker.db, clock: () => later }), workspaceId, findId);
        await expect.poll(() => sessionsWaitingForLock(db, 'assistant-reclaim-ask', replyIdeas), { timeout: 5_000 }).toBe(1);
        const dropped = dropLostReplies(worker.db, captureLogs().logger, later);
        await expect.poll(() => sessionsWaitingForLock(db, 'assistant-reclaim-worker', creditEntries), { timeout: 5_000 }).toBe(1);
        return { settled: Promise.allSettled([asked, dropped]) };
      });
      expect(await both.settled).toEqual([{ status: 'fulfilled', value: { text: REPLY } }, { status: 'fulfilled', value: undefined }]);
    } finally {
      await Promise.all([asker.pool.end(), worker.pool.end()]);
    }
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });

  it('gives a reply whose find was deleted meanwhile, without keeping it, and gives the credit back when there is none', async () => {
    for (const written of [true, false]) {
      const { workspaceId, findId } = await scoredFind();
      const logs = captureLogs();
      const asked = await askedSlowly({}, workspaceId, findId, 500, logs, written ? claudeAnswer({ reply: REPLY }) : claudeAnswer('', { stop_reason: 'refusal' }));
      await db.delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
      expect(await asked.answer).toEqual(written ? { text: REPLY } : 'declined');
      expect(await ideaOf(workspaceId, findId)).toBeUndefined();
      expect(await creditBalance(db, workspaceId)).toBe(written ? 4 : 5);
      expect(logs.lines().some(line => String(line.msg).startsWith('Reply idea not kept'))).toBe(written);
    }
  });

  it('asks Claude for nothing when, while it waits for its turn, its find is deleted or its reply is written', async () => {
    const own = appConnection('assistant-turns');
    try {
      for (const deleted of [true, false]) {
        const { workspaceId, findId } = await scoredFind();
        const before = claude.received().length;
        let asked!: Promise<ReplyIdea>;
        await db.transaction(async tx => {
          await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
          asked = replyIdea(contextOf({ db: own.db }), workspaceId, findId);
          await expect.poll(() => sessionsWaitingForLock(db, 'assistant-turns', workspaces), { timeout: 5_000 }).toBe(1);
          if (deleted) await tx.delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
          else await tx.insert(replyIdeas).values({ workspaceId, findId, text: REPLY, startedAt: NOW, writtenAt: NOW });
        });
        expect(await asked).toEqual(deleted ? 'missing' : { text: REPLY });
        expect(claude.received()).toHaveLength(before);
        expect(await creditBalance(db, workspaceId)).toBe(5);
      }
    } finally {
      await own.pool.end();
    }
  });

  it('counts as lost from when Claude is asked, not from before it waited its turn', async () => {
    const own = appConnection('assistant-late-turn');
    try {
      const { workspaceId, findId } = await scoredFind();
      const asked = new Date(NOW.getTime() + REPLY_LOST_MS);
      let now = NOW;
      let answer!: Promise<ReplyIdea>;
      const before = claude.received().length;
      claude.answer(MESSAGES_PATH, { ...claudeAnswer({ reply: REPLY }), delayMs: 500 });
      await db.transaction(async tx => {
        await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
        answer = replyIdea(contextOf({ db: own.db, clock: () => now }), workspaceId, findId);
        await expect.poll(() => sessionsWaitingForLock(db, 'assistant-late-turn', workspaces), { timeout: 5_000 }).toBe(1);
        now = asked;
      });
      await vi.waitFor(() => expect(claude.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
      await dropLostReplies(db, captureLogs().logger, new Date(asked.getTime() + REPLY_LOST_MS - 1));
      expect(await answer).toEqual({ text: REPLY });
      expect(await ideaOf(workspaceId, findId)).toMatchObject({ text: REPLY, startedAt: asked });
      expect(await creditBalance(db, workspaceId)).toBe(4);
    } finally {
      await own.pool.end();
    }
  });

  it('fails, logged at error, when the credit cannot be given back, which the worker then gives back', async () => {
    const { workspaceId, findId } = await scoredFind();
    const own = appConnection('assistant-lost-database');
    const logs = captureLogs();
    const asked = await askedSlowly({ db: own.db }, workspaceId, findId, 500, logs, claudeAnswer('', { stop_reason: 'refusal' }));
    await own.pool.end();
    const failure: unknown = await asked.answer.catch((err: unknown) => err);
    expect(failure).toMatchObject({ constructor: AggregateError, message: 'The reply idea was not written and its credit was not given back', errors: [expect.any(ClaudeDeclined), expect.any(Error)] });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, workspaceId, findId, chargeId: expect.any(String), err: expect.anything() }));
    expect(await creditBalance(db, workspaceId)).toBe(4);
    await dropLostReplies(db, captureLogs().logger, new Date(NOW.getTime() + REPLY_LOST_MS));
    await expectNothingTaken(workspaceId, findId, 5);
  });

  it('has the worker give the credit back when the find goes after its server stopped, and never one for a reply that was written', async () => {
    const lost = await scoredFind();
    const own = appConnection('assistant-lost-server');
    const asked = await askedSlowly({ db: own.db }, lost.workspaceId, lost.findId, 500);
    await own.pool.end();
    await expect(asked.answer).rejects.toThrow();
    const written = await scoredFind();
    answerReply();
    await replyIdea(contextOf(), written.workspaceId, written.findId);
    for (const { workspaceId } of [lost, written]) await db.delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    const logs = captureLogs();
    await dropLostReplies(db, logs.logger, new Date(NOW.getTime() + REPLY_LOST_MS - 1));
    expect(await creditBalance(db, lost.workspaceId)).toBe(4);
    await dropLostReplies(db, logs.logger, new Date(NOW.getTime() + REPLY_LOST_MS));
    expect(await creditBalance(db, lost.workspaceId)).toBe(5);
    expect(await creditBalance(db, written.workspaceId)).toBe(4);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceIds: [lost.workspaceId] }));
  });

  it('keeps the charge of a reply that was stored though the connection broke before the server heard of it', async () => {
    const { workspaceId, findId } = await scoredFind();
    const cut = await connectionCutAfter('update "reply_ideas"');
    try {
      answerReply();
      await expect(replyIdea(contextOf({ db: cut.db }), workspaceId, findId)).rejects.toThrow();
    } finally {
      await cut.close();
    }
    expect(await ideaOf(workspaceId, findId)).toMatchObject({ text: REPLY });
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });

  it.each(['a'.repeat(REPLY_LIMIT + 1), ' ', ...['email', 'phone', 'username', 'link', 'name'].map(mark => `Hi [${mark}], ask about permits.`)])('never keeps %j, and takes nothing for it', async reply => {
    const { workspaceId, findId } = await scoredFind();
    for (let tries = 0; tries < ANSWER_TRIES; tries += 1) answerReply(reply);
    expect(await replyIdea(contextOf(), workspaceId, findId)).toBe('declined');
    await expectNothingTaken(workspaceId, findId, 5);
  });

  it('takes the longest reply', async () => {
    const { workspaceId, findId } = await scoredFind();
    answerReply('a'.repeat(REPLY_LIMIT));
    expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text: 'a'.repeat(REPLY_LIMIT) });
  });

  it('goes with its workspace’s find, and the charge stays', async () => {
    const { workspaceId, findId, searchId } = await scoredFind();
    await db.update(workspaces).set({ searchLanguage: 'pt' }).where(eq(workspaces.id, workspaceId));
    // With its search deleted, the find has no offer to write from.
    await db.delete(searches).where(eq(searches.id, searchId));
    answerReply();
    expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text: REPLY });
    const asked = claudeRequest(claude.received().at(-1)!);
    expect(asked.context).toEqual({ offer: null, business: null });
    // What it sold went with it.
    expect(asked.system).toContain('someone who sells services or products');
    // So did its language, which leaves the one its workspace searches in.
    expect(asked.system).toContain('in the language of the title, or in Portuguese when there is none');
    await db.delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    expect(await ideaOf(workspaceId, findId)).toBeUndefined();
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });
});

describe('the lost-replies job', () => {
  it('gives back the credit of a reply lost with its server, and leaves the others', async () => {
    const { workspaceId, findId } = await scoredFind();
    const writing = await scoredFind(0, { workspaceId });
    const kept = await scoredFind(0, { workspaceId });
    const charge = async (createdAt: Date, reason = 'reply idea hold') => (await db.insert(creditEntries).values({ workspaceId, amount: -1, reason, createdAt }).returning({ id: creditEntries.id }))[0]!.id;
    const longAgo = new Date(NOW.getTime() - REPLY_LOST_MS);
    await db.insert(replyIdeas).values([
      { workspaceId, findId, startedAt: longAgo, chargeId: await charge(longAgo) },
      { workspaceId, findId: writing.findId, startedAt: new Date(longAgo.getTime() + 1), chargeId: await charge(new Date(longAgo.getTime() + 1)) },
      { workspaceId, findId: kept.findId, startedAt: longAgo, text: REPLY, writtenAt: longAgo, chargeId: await charge(longAgo, 'reply idea') }
    ]);
    const logs = captureLogs();
    const runner = { keys: keysOf('hosted'), endpoints: SEARCH_ENDPOINTS, sources: SOURCE_ENDPOINTS, claude: claude.origin, camera: '' };
    const job = { id: randomUUID(), kind: 'lost-replies', payload: {}, attempt: 1, maxAttempts: 5, lockedBy: 'assistant-test', lockedUntil: NOW };
    await jobHandlers(db, runner, NO_EMAILS, null)['lost-replies']!({}, { job, logger: logs.logger, now: NOW, signal: new AbortController().signal });
    expect(await creditBalance(db, workspaceId)).toBe(3);
    expect(await ideaOf(workspaceId, findId)).toBeUndefined();
    expect(await ideaOf(workspaceId, writing.findId)).toMatchObject({ text: null });
    expect(await ideaOf(workspaceId, kept.findId)).toMatchObject({ text: REPLY });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, findIds: [findId], workspaceIds: [workspaceId] }));
  });
});

describe('draftFor', () => {
  const drafted = { phrases: Array.from({ length: 10 }, (_, n) => `need a pool ${String.fromCharCode(97 + n)}`), exclusions: ['for hire'] };

  it('drafts a search on the workspace’s key, for no credits', async () => {
    const { workspaceId } = await scoredFind(0);
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    expect(await draftFor(contextOf(), workspaceId, { ...POOLS, offer: ' Custom pools ' })).toEqual(drafted);
    const call = claude.received().at(-1)!;
    expect(call.headers.authorization).toBe('Bearer claude-app');
    expect(claudeRequest(call).input).toEqual({ offer: 'Custom pools', audience: 'Homeowners', painPoints: ['no builder calls back'] });
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('drafts for a product when that is what the search sells', async () => {
    const { workspaceId } = await scoredFind(0);
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    await draftFor(contextOf(), workspaceId, { ...POOLS, sells: 'product' });
    expect(claudeRequest(claude.received().at(-1)!).system).toContain('someone who sells a product');
  });

  it('drafts by how the search charges and whether it has a smallest budget', async () => {
    const { workspaceId } = await scoredFind(0);
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    await draftFor(contextOf(), workspaceId, { ...POOLS, charges: 'free_build', minBudgets: [{ amount: 50, currency: 'USD', unit: 'design' }] });
    expect(claudeRequest(claude.received().at(-1)!).system).toMatch(/instead of upfront[^]*turns down low budgets/);
  });

  it('drafts by the workspace’s business', async () => {
    const { workspaceId } = await scoredFind(0);
    await saveBusiness(db, captureLogs().logger, workspaceId, { industry: 'Pools', services: 'Gunite pools', rates: null, area: 'Austin', portfolio: [] }, NOW);
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    await draftFor(contextOf(), workspaceId, POOLS);
    expect(claudeRequest(claude.received().at(-1)!).context).toEqual({ business: { industry: 'Pools', services: 'Gunite pools', area: 'Austin' }, tried: null });
  });

  it('refuses, logged, an offer no search may have, without asking Claude', async () => {
    const { workspaceId } = await scoredFind();
    const before = claude.received().length;
    for (const offer of [' ', 'a'.repeat(OFFER_LIMIT + 1)]) {
      const logs = captureLogs();
      await expect(draftFor(contextOf({}, logs), workspaceId, { ...POOLS, offer })).rejects.toThrow('refused');
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search not drafted: its offer is not valid', workspaceId }));
    }
    expect(claude.received()).toHaveLength(before);
  });

  it('says why there is no draft, and fails, logged, when Claude is down', async () => {
    const { workspaceId } = await scoredFind();
    expect(await draftFor(contextOf({ keys: keysOf('self-hosted') }), workspaceId, POOLS)).toBe('no-key');
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await draftFor(contextOf(), workspaceId, POOLS)).toBe('declined');
    claude.answer(MESSAGES_PATH, down);
    const logs = captureLogs();
    await expect(draftFor(contextOf({}, logs), workspaceId, POOLS)).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search not drafted', workspaceId, err: expect.anything() }));
  });
});

describe('painPointsFor', () => {
  const painPoints = ['no builder calls back', 'prices keep changing', 'the garden stays a mess'];
  const { painPoints: _, ...aimed } = POOLS;

  it('drafts by the offer, its audience and the business, for no credits', async () => {
    const { workspaceId } = await scoredFind(0);
    await saveBusiness(db, captureLogs().logger, workspaceId, { industry: 'Pools', services: 'Gunite pools', rates: null, area: 'Austin', portfolio: [] }, NOW);
    claude.answer(MESSAGES_PATH, claudeAnswer({ painPoints }));
    expect(await painPointsFor(contextOf(), workspaceId, aimed)).toEqual(painPoints);
    expect(claude.received().slice(-1).map(claudeRequest)).toMatchObject([{ input: { offer: 'Custom pools', audience: 'Homeowners' }, context: { business: { industry: 'Pools', services: 'Gunite pools', area: 'Austin' } } }]);
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('refuses, logged, an offer with no audience, without asking Claude', async () => {
    const { workspaceId } = await scoredFind();
    const before = claude.received().length;
    const logs = captureLogs();
    await expect(painPointsFor(contextOf({}, logs), workspaceId, { ...aimed, audience: ' ' })).rejects.toThrow('refused');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search not drafted: its offer is not valid', workspaceId }));
    expect(claude.received()).toHaveLength(before);
  });
});
