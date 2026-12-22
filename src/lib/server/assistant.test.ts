import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeUnavailable } from './ai/claude.js';
import { REPLY_LIMIT } from './ai/reply.js';
import { draftFor, REPLY_LOST_MS, replyIdea, type AssistantContext } from './assistant.js';
import { creditEntries, findScores, replyIdeas, searches, workspaceFinds, workspaces } from './db/schema.js';
import { saveProviderKey, type KeySettings } from './providers/keys.js';
import { creditBalance } from './runner/runs.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from './testing/claude-stand-in.js';
import { appConnection } from './testing/database.js';
import { newFind, newWorkspace } from './testing/finds.js';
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
const contextOf = (overrides: Partial<AssistantContext> = {}, logs: CapturedLogs = captureLogs()): AssistantContext => ({ db, logger: logs.logger, keys: keysOf('hosted'), claude: claude.origin, signal: new AbortController().signal, now: NOW, ...overrides });
const down = { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
const REPLY = 'Ask each builder who pulls the permit. I build pools and am glad to look at the plans.';
const answerReply = (reply = REPLY) => claude.answer(MESSAGES_PATH, claudeAnswer({ reply }));

/** A workspace with credits and a scored find of its search. */
async function scoredFind(credits = 5) {
  const { id: workspaceId } = await newWorkspace(db);
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  const [search] = await db.insert(searches).values({ workspaceId, name: 'Pools', offer: 'Custom pools by John Smith', phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: NOW }).returning({ id: searches.id });
  const find = await newFind(db);
  await db.insert(workspaceFinds).values({ workspaceId, findId: find.id, searchId: search!.id });
  await db.insert(findScores).values({ workspaceId, findId: find.id, type: 'request', intent: 90, summary: 'Wants a pool, call 512-555-0147.', location: 'Austin, Texas', budget: '$50,000', scoredAt: NOW });
  return { workspaceId, findId: find.id, searchId: search!.id };
}
const ideaOf = async (workspaceId: string, findId: string) => (await db.select().from(replyIdeas).where(and(eq(replyIdeas.workspaceId, workspaceId), eq(replyIdeas.findId, findId))))[0];

describe('replyIdea', () => {
  it('writes a reply from the find as it is stored for one credit, and gives the same one again for none', async () => {
    const { workspaceId, findId } = await scoredFind();
    answerReply();
    const before = claude.received().length;
    const logs = captureLogs();
    expect(await replyIdea(contextOf({}, logs), workspaceId, findId)).toEqual({ text: REPLY });
    const [call] = claude.received().slice(before);
    expect(call!.headers.authorization).toBe('Bearer claude-app');
    expect(claudeRequest(call!)).toMatchObject({
      model: 'claude-sonnet-5-6',
      context: { offer: 'Custom pools by [name]' },
      input: { title: 'Need a pool builder', summary: 'Wants a pool, call [phone].', type: 'request', location: 'Austin, Texas', budget: '$50,000' }
    });
    expect(await replyIdea(contextOf({ now: new Date(NOW.getTime() + 1) }), workspaceId, findId)).toEqual({ text: REPLY });
    expect(claude.received()).toHaveLength(before + 1);
    expect(await creditBalance(db, workspaceId)).toBe(4);
    const [charge] = await db.select({ id: creditEntries.id, amount: creditEntries.amount, createdAt: creditEntries.createdAt }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, 'reply idea')));
    expect(charge).toMatchObject({ amount: -1, createdAt: NOW });
    expect(await ideaOf(workspaceId, findId)).toEqual({ workspaceId, findId, text: REPLY, startedAt: NOW, writtenAt: NOW, chargeId: charge!.id });
    expect(logs.raw()).not.toMatch(/permit|Wants a pool/);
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

  it('gives the credit back when Claude writes none, and writes one on a later ask', async () => {
    const { workspaceId, findId } = await scoredFind(1);
    claude.answer(MESSAGES_PATH, down);
    const logs = captureLogs();
    await expect(replyIdea(contextOf({}, logs), workspaceId, findId)).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Reply idea not written', workspaceId, findId, err: expect.anything() }));
    expect(await creditBalance(db, workspaceId)).toBe(1);
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await replyIdea(contextOf(), workspaceId, findId)).toBe('declined');
    expect(await creditBalance(db, workspaceId)).toBe(1);
    expect(await ideaOf(workspaceId, findId)).toBeUndefined();
    answerReply();
    expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text: REPLY });
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('writes one reply on one credit when it is asked twice at once', async () => {
    const { workspaceId, findId } = await scoredFind();
    claude.respond(MESSAGES_PATH, () => ({ ...claudeAnswer({ reply: REPLY }), delayMs: 200 }));
    const before = claude.received().length;
    const answers = await Promise.all([1, 2, 3].map(() => replyIdea(contextOf(), workspaceId, findId)));
    expect(answers.filter(answer => answer === 'writing')).toHaveLength(2);
    expect(answers).toContainEqual({ text: REPLY });
    expect(claude.received()).toHaveLength(before + 1);
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });

  it('writes again, on the charge it has, a reply lost while it was written, and not before', async () => {
    const { workspaceId, findId } = await scoredFind();
    const [charge] = await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: 'reply idea' }).returning({ id: creditEntries.id });
    await db.insert(replyIdeas).values({ workspaceId, findId, startedAt: NOW, chargeId: charge!.id });
    expect(await replyIdea(contextOf({ now: new Date(NOW.getTime() + REPLY_LOST_MS - 1) }), workspaceId, findId)).toBe('writing');
    claude.answer(MESSAGES_PATH, claudeAnswer({ reply: REPLY }));
    const logs = captureLogs();
    expect(await replyIdea(contextOf({ now: new Date(NOW.getTime() + REPLY_LOST_MS) }, logs), workspaceId, findId)).toEqual({ text: REPLY });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Reply idea was lost while it was written; it is written again', findId }));
    expect(await creditBalance(db, workspaceId)).toBe(4);
    expect(await ideaOf(workspaceId, findId)).toMatchObject({ text: REPLY, chargeId: charge!.id });
  });

  it('never keeps a reply that is too long or repeats a mark', async () => {
    const { workspaceId, findId } = await scoredFind();
    for (const reply of ['a'.repeat(REPLY_LIMIT + 1), 'Hi [name], ask about permits.', ' ']) answerReply(reply);
    expect(await replyIdea(contextOf(), workspaceId, findId)).toBe('declined');
  });

  it('goes with its workspace’s find, and the charge stays', async () => {
    const { workspaceId, findId, searchId } = await scoredFind();
    // With its search deleted, the find has no offer to write from.
    await db.delete(searches).where(eq(searches.id, searchId));
    answerReply();
    expect(await replyIdea(contextOf(), workspaceId, findId)).toEqual({ text: REPLY });
    expect(claudeRequest(claude.received().at(-1)!).context).toEqual({ offer: null });
    await db.delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    expect(await ideaOf(workspaceId, findId)).toBeUndefined();
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });
});

describe('draftFor', () => {
  const drafted = { phrases: Array.from({ length: 10 }, (_, n) => `need a pool ${String.fromCharCode(97 + n)}`), exclusions: ['for hire'] };

  it('drafts a search on the workspace’s key, for no credits', async () => {
    const { workspaceId } = await scoredFind(0);
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    expect(await draftFor(contextOf(), workspaceId, 'Custom pools')).toEqual(drafted);
    expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('says why there is no draft, and fails, logged, when Claude is down', async () => {
    const { workspaceId } = await scoredFind();
    expect(await draftFor(contextOf({ keys: keysOf('self-hosted') }), workspaceId, 'Custom pools')).toBe('no-key');
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await draftFor(contextOf(), workspaceId, 'Custom pools')).toBe('declined');
    claude.answer(MESSAGES_PATH, down);
    const logs = captureLogs();
    await expect(draftFor(contextOf({}, logs), workspaceId, 'Custom pools')).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search not drafted', workspaceId, err: expect.anything() }));
  });
});
