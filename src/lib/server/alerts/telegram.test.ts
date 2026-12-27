import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Queryable } from '../db/client.js';
import { jobs, memberships, MOST_TASKS, notificationFinds, notifications, searches, telegramChats, workspaceFinds } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import type { ClaimedJob } from '../jobs/queue.js';
import { HOUR_MS } from '../search/window.js';
import { found, newOwner, NO_EMAILS, type FoundFields, type Owned } from '../testing/alerts.js';
import { ORIGIN } from '../testing/auth.js';
import { appConnection } from '../testing/database.js';
import { unseen } from '../testing/jobs.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type Answer, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsTelegram, botPath, TEST_BOT_TOKEN, type TestBot } from '../testing/telegram.js';
import { dispatchTelegrams } from './dispatch.js';
import { SEND_ATTEMPTS } from './send.js';
import { LISTED_FINDS, sendTelegram, TELEGRAM_JOB, telegramText } from './telegram.js';
import type { TelegramSettings } from './telegram-chats.js';

const { db, pool } = appConnection();
let service: SearchStandIn;
let telegram: TestBot;
let settings: TelegramSettings;
beforeEach(async () => {
  service = await startSearchStandIn();
  telegram = answerAsTelegram(service);
  settings = { endpoint: service.origin, keys: { mode: 'hosted', appKeys: { telegram: { botToken: TEST_BOT_TOKEN } }, sealKey: Buffer.alloc(32, 6) } };
  return () => service.close();
});
afterAll(() => pool.end());

const NOW = new Date('2026-12-22T12:00:00.000Z');
const after = (time: Date, ms: number) => new Date(time.getTime() + ms);
const quiet = () => captureLogs().logger;

/** An owner who connected a chat, with a search that notifies them. */
async function connected(tx: Queryable, { chatId = 42, since = NOW, search: overrides = {} }: { chatId?: number; since?: Date; search?: Partial<typeof searches.$inferInsert> } = {}) {
  const owner = await newOwner(tx);
  await tx.insert(telegramChats).values({ userId: owner.userId, chatId, createdAt: since });
  return { owner, search: await notifying(tx, owner, overrides) };
}
async function notifying(tx: Queryable, { workspaceId }: Owned, overrides: Partial<typeof searches.$inferInsert> = {}) {
  const [search] = await tx
    .insert(searches)
    .values({ workspaceId, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', notifySince: NOW, ...overrides })
    .returning();
  return search!;
}
const messagesOf = (tx: Queryable, workspaceId: string) => tx.select().from(notifications).where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.channel, 'telegram'))).orderBy(notifications.createdAt);
const toldIn = async (tx: Queryable, notificationId: string) => (await tx.select({ findId: notificationFinds.findId }).from(notificationFinds).where(eq(notificationFinds.notificationId, notificationId))).map(row => row.findId).sort();
const chatOf = async (tx: Queryable, { userId }: Owned) => (await tx.select().from(telegramChats).where(eq(telegramChats.userId, userId)))[0];

// Dispatching reaches every connected chat, so each test runs in a transaction that is undone.
describe('dispatchTelegrams', () => {
  it('queues one message of all a search’s new finds since the chat was connected, once', () =>
    unseen(db, async tx => {
      const { owner, search } = await connected(tx, { search: { notifySince: after(NOW, -HOUR_MS) } });
      await found(tx, search, after(NOW, -1));
      const told = [await found(tx, search, NOW), await found(tx, search, after(NOW, 5))].sort();
      await found(tx, search, NOW, { score: 10 });
      await found(tx, search, NOW, { status: 'opened' });
      const logs = captureLogs();
      expect(await dispatchTelegrams(tx, logs.logger, after(NOW, 10))).toEqual({ due: 1, messages: 1, finds: 2, failures: [] });
      const [message, ...more] = await messagesOf(tx, owner.workspaceId);
      expect(more).toEqual([]);
      expect(await toldIn(tx, message!.id)).toEqual(told);
      const queued = (await tx.select().from(jobs).where(eq(jobs.kind, TELEGRAM_JOB))).filter(job => (job.payload as { notificationId: string }).notificationId === message!.id);
      expect(queued).toMatchObject([{ maxAttempts: SEND_ATTEMPTS, runAt: after(NOW, 10) }]);
      expect(await dispatchTelegrams(tx, quiet(), after(NOW, 20))).toEqual({ due: 1, messages: 0, finds: 0, failures: [] });
    }));

  it('queues nothing for a paused or silent search, or an owner whose chat ended or who has none, and gives a member none of their own', () =>
    unseen(db, async tx => {
      const { owner } = await connected(tx, { search: { pausedAt: NOW } });
      const ended = await connected(tx);
      await tx.update(telegramChats).set({ endedAt: NOW }).where(eq(telegramChats.userId, ended.owner.userId));
      const chatless = await newOwner(tx);
      await tx.insert(memberships).values({ workspaceId: chatless.workspaceId, userId: owner.userId, role: 'member' });
      for (const search of [await notifying(tx, owner, { notifySince: null }), ended.search, await notifying(tx, chatless)]) await found(tx, search, NOW);
      expect(await dispatchTelegrams(tx, quiet(), NOW)).toEqual({ due: 0, messages: 0, finds: 0, failures: [] });
    }));

  it('records a message as failed once its job ran out of tries', () =>
    unseen(db, async tx => {
      const { owner, search } = await connected(tx);
      await found(tx, search, NOW);
      await dispatchTelegrams(tx, quiet(), NOW);
      const [message] = await messagesOf(tx, owner.workspaceId);
      await tx.update(jobs).set({ status: 'failed', finishedAt: NOW }).where(eq(jobs.dedupeKey, `${TELEGRAM_JOB}:${message!.id}`));
      const logs = captureLogs();
      await dispatchTelegrams(tx, logs.logger, after(NOW, 60_000));
      expect(await messagesOf(tx, owner.workspaceId)).toMatchObject([{ sentAt: null, failedAt: after(NOW, 60_000) }]);
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: after(NOW, 60_000), endedAt: null });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Telegram alert failed: its job ran out of tries', notificationId: message!.id }));
    }));

  it('never tells of a find twice, and tells of each that came while its search notified', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ search: fc.nat({ max: 1 }), finds: fc.nat({ max: 4 }), paused: fc.boolean() }), { minLength: 1, maxLength: 5 }), steps =>
        unseen(db, async tx => {
          const { owner, search } = await connected(tx);
          const both = [search, await notifying(tx, owner)];
          const all: string[] = [];
          for (const [at, step] of steps.entries()) {
            const now = after(NOW, at * 60_000);
            for (let count = 0; count < step.finds; count += 1) all.push(await found(tx, both[step.search]!, now));
            await tx.update(searches).set({ pausedAt: step.paused ? now : null }).where(eq(searches.id, both[step.search]!.id));
            expect((await dispatchTelegrams(tx, quiet(), now)).failures).toEqual([]);
          }
          await tx.update(searches).set({ pausedAt: null }).where(inArray(searches.id, both.map(({ id }) => id)));
          await dispatchTelegrams(tx, quiet(), after(NOW, HOUR_MS));
          const told: string[] = [];
          for (const { id } of await messagesOf(tx, owner.workspaceId)) told.push(...(await toldIn(tx, id)));
          expect(told.sort()).toEqual(all.sort());
        })
      ),
      { numRuns: 15 }
    );
  }, 30_000);
});

describe('sendTelegram', () => {
  interface Queued {
    tx: Queryable;
    owner: Owned;
    search: { id: string };
    finds: string[];
    id: string;
    /** Sends it, and returns what it logged and whether it threw. */
    send: (options?: { now?: Date; settings?: TelegramSettings }) => Promise<{ logs: CapturedLogs; thrown: unknown }>;
    stored: () => Promise<typeof notifications.$inferSelect | undefined>;
  }
  /** Runs checks on a queued message of these finds. */
  const queued = (each: readonly FoundFields[], check: (queued: Queued) => Promise<void>) =>
    unseen(db, async tx => {
      const { owner, search } = await connected(tx);
      const finds: string[] = [];
      for (const fields of each) finds.push(await found(tx, search, NOW, fields));
      await dispatchTelegrams(tx, quiet(), NOW);
      const stored = async () => (await messagesOf(tx, owner.workspaceId))[0];
      const { id } = (await stored())!;
      const send: Queued['send'] = async ({ now = NOW, settings: used = settings } = {}) => {
        const logs = captureLogs();
        const job: ClaimedJob = { id: randomUUID(), kind: TELEGRAM_JOB, payload: {}, attempt: 1, maxAttempts: SEND_ATTEMPTS, lockedBy: 'test', lockedUntil: now };
        const thrown = await sendTelegram(tx, used, ORIGIN, { notificationId: id }, { job, logger: logs.logger, now }).then(() => undefined, (err: unknown) => err);
        return { logs, thrown };
      };
      await check({ tx, owner, search, finds, id, send, stored });
    });

  it('sends the find to its owner’s chat once, with a link to it and no preview of the page', () =>
    queued([{ title: 'Need a pool', score: 91 }], async ({ tx, owner, finds, send, stored }) => {
      await tx.update(telegramChats).set({ failedAt: NOW }).where(eq(telegramChats.userId, owner.userId));
      const { logs, thrown } = await send();
      expect(thrown).toBeUndefined();
      const message = { chat_id: 42, text: `Need a pool\n\nWants a pool built.\n\nScore 91 · example.com · Pools\n\n${ORIGIN}/app/finds/${finds[0]}`, link_preview_options: { is_disabled: true } };
      expect(telegram.sent()).toEqual([message]);
      expect(await stored()).toMatchObject({ attemptedAt: NOW, sentAt: NOW, failedAt: null });
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: null, endedAt: null });
      expect(logs.raw()).not.toMatch(/Need a pool|"?chatI?d?"?:42|test_bot-token/);
      await send({ now: after(NOW, 1) });
      expect(telegram.sent()).toHaveLength(1);
    }));

  it('leaves out what its user hid since, and drops a message with nothing left or nobody to send it to', async () => {
    await queued([{ title: 'Kept' }, { title: 'Hidden' }], async ({ tx, finds, send }) => {
      await tx.update(workspaceFinds).set({ status: 'hidden', statusBeforeHidden: 'new' }).where(eq(workspaceFinds.findId, finds[1]!));
      await send();
      expect(telegram.sent()).toMatchObject([{ text: expect.stringMatching(/^Kept\n/) }]);
    });
    const drops: ((queued: Queued) => PromiseLike<unknown>)[] = [
      ({ tx, finds }) => tx.update(workspaceFinds).set({ status: 'hidden', statusBeforeHidden: 'new' }).where(inArray(workspaceFinds.findId, finds)),
      ({ tx, owner }) => tx.delete(telegramChats).where(eq(telegramChats.userId, owner.userId)),
      ({ tx, owner }) => tx.update(telegramChats).set({ endedAt: NOW }).where(eq(telegramChats.userId, owner.userId)),
      ({ tx, search }) => tx.update(searches).set({ pausedAt: NOW }).where(eq(searches.id, search.id)),
      ({ tx, search }) => tx.update(searches).set({ notifySince: null }).where(eq(searches.id, search.id))
    ];
    for (const drop of drops)
      await queued([{}], async all => {
        await drop(all);
        const { logs, thrown } = await all.send();
        expect(thrown).toBeUndefined();
        expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: expect.stringMatching(/^Telegram alert dropped: /), notificationId: all.id });
        expect(await all.stored()).toBeUndefined();
      });
    expect(telegram.sent()).toHaveLength(1);
  });

  it('ends a chat that Telegram says takes no more messages, and tries no more', async () => {
    const gone: Answer[] = [
      { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } },
      { status: 400, body: { ok: false, description: 'Bad Request: chat not found' } }
    ];
    for (const answer of gone)
      await queued([{}], async ({ tx, owner, send, stored }) => {
        service.answer(botPath('sendMessage'), answer);
        const { logs, thrown } = await send();
        expect(thrown).toMatchObject({ status: answer.status });
        expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, gone: true, userId: owner.userId }));
        expect(await chatOf(tx, owner)).toMatchObject({ failedAt: null, endedAt: NOW });
        const sent = telegram.sent().length;
        expect((await send({ now: after(NOW, 60_000) })).thrown).toBeUndefined();
        expect(await stored()).toBeUndefined();
        expect(telegram.sent()).toHaveLength(sent);
      });
  });

  it('tells the user when a message is refused, tries it again, and clears that once one arrives', async () => {
    const refusals: Answer[] = [
      { status: 429, body: { ok: false, description: 'Too Many Requests: retry after 5' } },
      { status: 400, body: { ok: false, description: 'Bad Request: message is too long' } },
      { status: 401, body: { ok: false, description: 'Unauthorized' } }
    ];
    for (const answer of refusals)
      await queued([{}], async ({ tx, owner, send, stored }) => {
        service.answer(botPath('sendMessage'), answer);
        const { logs, thrown } = await send();
        expect(thrown).toMatchObject({ status: answer.status });
        expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Telegram alert not sent: Telegram refused it', attempt: 1 });
        expect(await stored()).toMatchObject({ attemptedAt: null, sentAt: null, failedAt: null });
        expect(await chatOf(tx, owner)).toMatchObject({ failedAt: NOW, endedAt: null });
        const later = after(NOW, 60_000);
        expect((await send({ now: later })).thrown).toBeUndefined();
        expect(await stored()).toMatchObject({ sentAt: later });
        expect(await chatOf(tx, owner)).toMatchObject({ failedAt: null });
      });
  });

  it('sends each owner only their own finds, and ends only the chat that Telegram says is gone', () =>
    queued([{ title: 'First owner’s' }], async ({ tx, owner, send }) => {
      const other = await connected(tx, { chatId: 43 });
      await found(tx, other.search, NOW, { title: 'Second owner’s' });
      await dispatchTelegrams(tx, quiet(), NOW);
      const [theirs] = await messagesOf(tx, other.owner.workspaceId);
      await sendTelegram(tx, settings, ORIGIN, { notificationId: theirs!.id }, { job: { attempt: 1 } as ClaimedJob, logger: quiet(), now: NOW });
      expect(telegram.sent()).toMatchObject([{ chat_id: 43, text: expect.stringMatching(/^Second owner’s\n/) }]);
      service.answer(botPath('sendMessage'), { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } });
      await send();
      expect(telegram.sent().at(-1)).toMatchObject({ chat_id: 42, text: expect.stringMatching(/^First owner’s\n/) });
      expect([await chatOf(tx, owner), await chatOf(tx, other.owner)]).toMatchObject([{ endedAt: NOW }, { failedAt: null, endedAt: null }]);
    }));

  it('sends no message to a chat that was connected after it was queued', () =>
    queued([{}], async ({ tx, owner, send, stored }) => {
      await tx.update(telegramChats).set({ chatId: 44, createdAt: after(NOW, 1) }).where(eq(telegramChats.userId, owner.userId));
      expect((await send({ now: after(NOW, 60_000) })).thrown).toBeUndefined();
      expect(await stored()).toBeUndefined();
      expect(telegram.sent()).toEqual([]);
    }));

  it('tells the user of a message given up because its worker stopped while sending it', () =>
    queued([{}], async ({ tx, owner, id, send, stored }) => {
      await tx.update(notifications).set({ attemptedAt: NOW }).where(eq(notifications.id, id));
      const later = after(NOW, HOUR_MS);
      await send({ now: later });
      expect(await stored()).toMatchObject({ sentAt: null, failedAt: later });
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: later, endedAt: null });
      expect(telegram.sent()).toEqual([]);
    }));

  it('says nothing of an earlier message given up on a chat that was connected since', async () => {
    const reconnect = ({ tx, owner }: Queued) => tx.update(telegramChats).set({ createdAt: after(NOW, 1) }).where(eq(telegramChats.userId, owner.userId));
    await queued([{}], async all => {
      await reconnect(all);
      await all.tx.update(notifications).set({ attemptedAt: NOW }).where(eq(notifications.id, all.id));
      await all.send({ now: after(NOW, HOUR_MS) });
      expect(await all.stored()).toMatchObject({ failedAt: after(NOW, HOUR_MS) });
      expect(await chatOf(all.tx, all.owner)).toMatchObject({ failedAt: null, endedAt: null });
    });
    await queued([{}], async all => {
      await reconnect(all);
      await all.tx.update(jobs).set({ status: 'failed', finishedAt: NOW }).where(eq(jobs.dedupeKey, `${TELEGRAM_JOB}:${all.id}`));
      await dispatchTelegrams(all.tx, quiet(), after(NOW, HOUR_MS));
      expect(await all.stored()).toMatchObject({ failedAt: after(NOW, HOUR_MS) });
      expect(await chatOf(all.tx, all.owner)).toMatchObject({ failedAt: null, endedAt: null });
    });
  });

  it('does not end a chat that its user connected again while a message to it was on its way', () =>
    queued([{}], async ({ tx, owner, send }) => {
      service.answer(botPath('sendMessage'), { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' }, delayMs: 300 });
      const sending = send();
      await expect.poll(telegram.sent).toHaveLength(1);
      await tx.update(telegramChats).set({ createdAt: after(NOW, 1) }).where(eq(telegramChats.userId, owner.userId));
      expect((await sending).thrown).toMatchObject({ status: 403 });
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: null, endedAt: null });
    }));

  it('does not send again what Telegram may have taken', () =>
    queued([{}], async ({ tx, owner, send, stored }) => {
      service.answer(botPath('sendMessage'), { status: 403, body: 'broken' });
      expect((await send()).thrown).toBeUndefined();
      expect(await stored()).toMatchObject({ attemptedAt: NOW, sentAt: null, failedAt: NOW });
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: NOW, endedAt: null });
      await send({ now: after(NOW, 60_000) });
      expect(telegram.sent()).toHaveLength(1);
    }));

  it('fails, tells the user and waits for a bot when the workspace has none', () =>
    queued([{}], async ({ tx, owner, send, stored }) => {
      const without = { ...settings, keys: { ...settings.keys, appKeys: {} } };
      expect((await send({ settings: without })).thrown).toMatchObject({ message: expect.stringContaining('has no Telegram bot') });
      expect(await stored()).toMatchObject({ attemptedAt: null, failedAt: null });
      expect(await chatOf(tx, owner)).toMatchObject({ failedAt: NOW, endedAt: null });
      await send();
      expect(telegram.sent()).toHaveLength(1);
    }));

  it('runs as the worker’s job', () =>
    unseen(db, async tx => {
      const logs = captureLogs();
      const runner = { keys: settings.keys, endpoints: service.endpoints, sources: {} as never, claude: service.origin, camera: '' };
      await jobHandlers(tx as never, runner, { ...NO_EMAILS, telegram: settings }, null)[TELEGRAM_JOB]!({ notificationId: randomUUID() }, { job: {} as never, logger: logs.logger, now: NOW, signal: new AbortController().signal });
      expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Telegram alert not sent: its workspace was deleted or its finds expired' });
    }));
});

/** What goes first in a community with as long a name as there is. */
const LONG_FIRST = [{ key: 'reddit.com/r/n', name: `LinkedIn group ${'n'.repeat(100)}`, left: 50 }];

describe('telegramText', () => {
  const find = (at: number, fields: { title?: string | null; summary?: string; site?: string } = {}) => ({ id: `find-${at}`, url: 'https://example.com/a', site: 'example.com', title: `Title ${at}`, publishedAt: NOW, foundAt: NOW, place: null, kind: 'request' as const, score: 90 - at, summary: `Summary ${at}`, ...fields });
  const SEARCH = { id: 'search-1', name: 'Pools', client: false, first: [] };

  it('calls a find with no title by its summary, once', () => {
    expect(telegramText(ORIGIN, SEARCH, [find(1, { title: null })])).toBe(`Summary 1\n\nScore 89 · example.com · Pools\n\n${ORIGIN}/app/finds/find-1`);
  });

  it('lists several, best first, up to a few, and links to the inbox for the rest', () => {
    const listed = [1, 2].map(at => `Title ${at}\nScore ${90 - at} · example.com\n${ORIGIN}/app/finds/find-${at}`);
    const inbox = `${ORIGIN}/app?search=search-1`;
    expect(telegramText(ORIGIN, SEARCH, [find(1), find(2)])).toBe(['2 new finds: Pools', ...listed, `All its finds: ${inbox}`].join('\n\n'));
    const full = Array.from({ length: LISTED_FINDS + 1 }, (_each, at) => find(at));
    expect(telegramText(ORIGIN, SEARCH, full.slice(1))).toContain(`Title ${LISTED_FINDS}\n`);
    const over = telegramText(ORIGIN, SEARCH, full);
    expect(over).toMatch(new RegExp(`^${LISTED_FINDS + 1} new finds`));
    expect(over).not.toContain(`Title ${LISTED_FINDS}\n`);
    expect(over).toMatch(/\n\nThe other 1: \S+$/);
  });

  it('lists every sales task of a client’s day, and links to its tasks', () => {
    const CLIENT = { id: 'client-1', name: 'Acme', client: true, first: [] };
    const text = telegramText(ORIGIN, CLIENT, Array.from({ length: LISTED_FINDS + 1 }, (_each, at) => find(at)));
    expect(text).toMatch(new RegExp(`^${LISTED_FINDS + 1} sales tasks today: Acme\n`));
    expect(text).toContain(`Title ${LISTED_FINDS}\n`);
    expect(text.endsWith(`\n\nAll its tasks: ${ORIGIN}/app/clients/client-1`)).toBe(true);
    const longest = Array.from({ length: MOST_TASKS }, (_each, at) => find(at, { title: '🏊'.repeat(200), site: 's'.repeat(253) }));
    expect(telegramText(ORIGIN, { ...CLIENT, first: LONG_FIRST }, longest).length).toBeLessThanOrEqual(4_096);
    expect(telegramText(ORIGIN, CLIENT, [find(1)])).toContain('\n\nSales task · Score 89 · example.com · Acme\n\n');
  });

  it('says how much goes before the tasks in stealth mode', () => {
    const client = { id: 'client-1', name: 'Acme', client: true, first: [{ key: 'reddit.com/r/pools', name: 'r/pools', left: 18 }] };
    const LINE = 'Stealth mode: do 18 ordinary interactions in r/pools before your next sales reply there.';
    expect(telegramText(ORIGIN, client, [find(1), find(2)]).split('\n\n').slice(0, 2)).toEqual(['2 sales tasks today: Acme', LINE]);
    expect(telegramText(ORIGIN, client, [find(1)]).split('\n\n').at(-2)).toBe(LINE);
  });

  it('stays within what Telegram takes, whatever the finds say', async () => {
    const long = fc.string({ unit: fc.constantFrom('a', ' ', '\n', '🏊'), minLength: 1, maxLength: 3_000, size: 'max' });
    await fc.assert(
      fc.property(fc.array(fc.record({ title: fc.option(long), summary: long, site: fc.string({ unit: fc.constant('s'), maxLength: 253, size: 'max' }) }), { minLength: 1, maxLength: 12, size: 'max' }), fc.string({ unit: fc.constantFrom('n', '🏊'), minLength: 1, maxLength: 100, size: 'max' }), (told, name) => {
        for (const [client, listed] of [[false, told], [true, told.slice(0, MOST_TASKS)]] as const) expect(telegramText(ORIGIN, { id: randomUUID(), name, client, first: client ? LONG_FIRST : [] }, listed.map((each, at) => find(at, each))).length).toBeLessThanOrEqual(4_096);
      }),
      // Such long texts take minutes to shrink.
      { endOnFailure: true }
    );
  });
});
