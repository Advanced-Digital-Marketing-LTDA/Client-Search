import { and, eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSession } from '../auth/sessions.js';
import { saveClient } from '../clients.js';
import { setRatio, setStealth } from '../communities.js';
import type { Queryable } from '../db/client.js';
import { clientDays, clients, clientTasks, findStatus, jobs, MOST_TASKS, notificationFinds, notifications, searches, telegramChats, workspaceFinds, workspaces } from '../db/schema.js';
import type { ClaimedJob } from '../jobs/queue.js';
import { createMailer } from '../mail/mailer.js';
import { TASK_POSTS_JOB, TASK_POSTS_WAIT_MS } from '../ordinary.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { found, newOwner, TEST_PUSH, type Owned } from '../testing/alerts.js';
import { ORIGIN } from '../testing/auth.js';
import { joinAt } from '../testing/communities.js';
import { appConnection } from '../testing/database.js';
import { unseen } from '../testing/jobs.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { newPushBrowser } from '../testing/push-browser.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsTelegram, TEST_BOT_TOKEN } from '../testing/telegram.js';
import { saveDevice } from './devices.js';
import { dispatchAlerts, dispatchTasks } from './dispatch.js';
import { EMAIL_JOB, failedEmails, sendAlert } from './email.js';
import { PUSH_JOB, sendPush } from './push.js';
import { FRESH_DAYS, isReachable, pickTasks } from './tasks.js';
import { sendTelegram, TELEGRAM_JOB } from './telegram.js';

const { db, pool } = appConnection();
let catcher: MailCatcher;
let service: SearchStandIn;
beforeAll(async () => {
  catcher = await startMailCatcher();
  service = await startSearchStandIn();
});
afterAll(async () => {
  await catcher.close();
  await service.close();
  await pool.end();
});

/** Nine in the morning in UTC, when the clients here get their tasks. */
const NINE = new Date('2026-12-22T09:00:00.000Z');
const after = (time: Date, ms: number) => new Date(time.getTime() + ms);
const quiet = () => captureLogs().logger;

async function newClient(tx: Queryable, { workspaceId }: Pick<Owned, 'workspaceId'>, overrides: Partial<typeof clients.$inferInsert> = {}) {
  const [client] = await tx.insert(clients).values({ workspaceId, name: 'Acme', tasksPerDay: 2, hour: 9, timeZone: 'UTC', nextAt: NINE, notify: false, email: false, ...overrides }).returning();
  return client!;
}
async function searchFor(tx: Queryable, { workspaceId, id }: { workspaceId: string; id: string | null }, overrides: Partial<typeof searches.$inferInsert> = {}) {
  const [search] = await tx.insert(searches).values({ workspaceId, clientId: id, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', ...overrides }).returning();
  return search!;
}
const tasksOf = async (tx: Queryable, clientId: string, day: string) => (await tx.select({ findId: clientTasks.findId }).from(clientTasks).where(and(eq(clientTasks.clientId, clientId), eq(clientTasks.day, day)))).map(row => row.findId).sort();
const daysOf = async (tx: Queryable, clientId: string) => tx.select({ day: clientDays.day, wanted: clientDays.wanted, picked: clientDays.picked }).from(clientDays).where(eq(clientDays.clientId, clientId)).orderBy(clientDays.day);
const nextOf = async (tx: Queryable, clientId: string) => (await tx.select({ at: clients.nextAt }).from(clients).where(eq(clients.id, clientId)))[0]!.at;
const messagesOf = (tx: Queryable, workspaceId: string) => tx.select().from(notifications).where(eq(notifications.workspaceId, workspaceId)).orderBy(notifications.channel);

// Dispatching reaches every client whose tasks are due, so each test runs in a transaction that is undone.
describe('dispatchTasks', () => {
  it('never picks a find twice, nor more a day than asked for, nor a worse one before a better one', async () => {
    const step = fc.record({ scores: fc.array(fc.integer({ min: 30, max: 100 }), { maxLength: 8 }), second: fc.boolean(), tasksPerDay: fc.integer({ min: 1, max: MOST_TASKS }), runs: fc.integer({ min: 1, max: 2 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 5 }), steps =>
        unseen(db, async tx => {
          const client = await newClient(tx, await newOwner(tx));
          const both = [await searchFor(tx, client), await searchFor(tx, client)];
          /** The finds no day has picked yet that score enough, by their score. */
          const left = new Map<string, number>();
          for (const [at, { scores, second, tasksPerDay, runs }] of steps.entries()) {
            const now = after(NINE, at * DAY_MS);
            for (const score of scores) {
              const id = await found(tx, both[Number(second)]!, after(now, -HOUR_MS), { score });
              if (score >= 40) left.set(id, score);
            }
            await tx.update(clients).set({ tasksPerDay }).where(eq(clients.id, client.id));
            for (let run = 0; run < runs; run += 1) expect((await dispatchTasks(tx, quiet(), after(now, run * 60_000))).failures).toEqual([]);
            const picked = await tasksOf(tx, client.id, now.toISOString().slice(0, 10));
            expect(picked).toHaveLength(Math.min(tasksPerDay, left.size));
            const pickedScores = picked.map(id => left.get(id)!);
            for (const id of picked) expect(left.delete(id)).toBe(true);
            expect(Math.min(101, ...pickedScores)).toBeGreaterThanOrEqual(Math.max(0, ...left.values()));
          }
        })
      ),
      { numRuns: 15 }
    );
  }, 60_000);

  it('picks only fresh finds of the client’s running searches that score enough, that its user has not seen and that nothing told of', () =>
    unseen(db, async tx => {
      const owner = await newOwner(tx);
      const client = await newClient(tx, owner, { tasksPerDay: 10 });
      const other = await newClient(tx, owner, { name: 'Best', nextAt: after(NINE, DAY_MS) });
      const search = await searchFor(tx, client, { minScore: 80, minBudgets: [{ amount: 50, currency: 'USD', unit: 'design' }] });
      const oldest = after(NINE, -FRESH_DAYS * DAY_MS);
      const good = [await found(tx, search, oldest, { score: 80 }), await found(tx, search, after(NINE, -1), { score: 95, pays: [50, 'design'] })].sort();
      await found(tx, search, oldest, { pays: [49, 'design'] });
      await found(tx, search, after(oldest, -1));
      await found(tx, search, oldest, { score: 79 });
      for (const status of findStatus.enumValues.filter(each => each !== 'new')) await found(tx, search, oldest, { status });
      await found(tx, search, oldest, { savedAt: oldest });
      for (const not of [await searchFor(tx, client, { pausedAt: oldest }), await searchFor(tx, other), await searchFor(tx, { ...client, id: null })]) await found(tx, not, oldest);
      const told = await found(tx, search, oldest);
      // Another workspace was told of the same post, and has it as a task.
      const others = await newOwner(tx);
      const theirs = await newClient(tx, others);
      const shared = await found(tx, search, oldest);
      await found(tx, await searchFor(tx, theirs), oldest, { id: shared });
      await tx.insert(clientDays).values({ clientId: theirs.id, day: '2026-12-21', wanted: 1, picked: 1 });
      await tx.insert(clientTasks).values({ workspaceId: others.workspaceId, findId: shared, clientId: theirs.id, day: '2026-12-21' });
      const [heard] = await tx.insert(notifications).values({ workspaceId: others.workspaceId, clientId: theirs.id, channel: 'email', createdAt: oldest }).returning();
      await tx.insert(notificationFinds).values({ workspaceId: others.workspaceId, findId: shared, channel: 'email', notificationId: heard!.id });
      await tx.update(clients).set({ nextAt: after(NINE, DAY_MS) }).where(eq(clients.id, theirs.id));
      const [earlier] = await tx.insert(notifications).values({ workspaceId: client.workspaceId, searchId: search.id, channel: 'email', createdAt: oldest }).returning();
      await tx.insert(notificationFinds).values({ workspaceId: client.workspaceId, findId: told, channel: 'email', notificationId: earlier!.id });
      expect(await dispatchTasks(tx, quiet(), NINE)).toEqual({ due: 1, messages: 0, finds: 3, failures: [] });
      expect(await tasksOf(tx, client.id, '2026-12-22')).toEqual([...good, shared].sort());
      expect(await daysOf(tx, client.id)).toEqual([{ day: '2026-12-22', wanted: 10, picked: 3 }]);
      expect(await daysOf(tx, other.id)).toEqual([]);
    }));

  it('picks the newest of finds that score the same', () =>
    unseen(db, async tx => {
      const client = await newClient(tx, await newOwner(tx));
      const search = await searchFor(tx, client);
      const [, newest, newer] = [await found(tx, search, after(NINE, -3 * HOUR_MS)), await found(tx, search, after(NINE, -HOUR_MS)), await found(tx, search, after(NINE, -2 * HOUR_MS))];
      await dispatchTasks(tx, quiet(), NINE);
      expect(await tasksOf(tx, client.id, '2026-12-22')).toEqual([newest, newer].sort());
    }));

  it('only moves on to later days, however its hour and time zone are changed', async () => {
    const zone = fc.constantFrom('Pacific/Auckland', 'Australia/Sydney', 'UTC', 'America/New_York', 'Pacific/Honolulu');
    const step = fc.record({ hour: fc.integer({ min: 0, max: 23 }), timeZone: zone, waitHours: fc.integer({ min: 1, max: 40 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 8 }), steps =>
        unseen(db, async tx => {
          const { workspaceId } = await newOwner(tx);
          const client = await newClient(tx, { workspaceId });
          let now = NINE;
          let days: string[] = [];
          for (const { hour, timeZone, waitHours } of steps) {
            await dispatchTasks(tx, quiet(), now);
            const had = (await daysOf(tx, client.id)).map(({ day }) => day);
            expect(had.length - days.length).toBeLessThanOrEqual(1);
            expect(had.slice(0, days.length)).toEqual(days);
            days = had;
            await saveClient({ db: tx as typeof db, logger: quiet(), now }, { workspaceId, clientId: client.id }, { name: 'Acme', tasksPerDay: 1, hour, timeZone, notify: false, email: false, searchIds: [], hadIds: [] });
            now = after(now, waitHours * HOUR_MS);
          }
        })
      ),
      { numRuns: 40 }
    );
  }, 60_000);

  it('waits for the client’s hour, then picks once for that day on its clocks, also when the hour is changed or the worker was down', () =>
    unseen(db, async tx => {
      const client = await newClient(tx, await newOwner(tx), { tasksPerDay: 1, hour: 23, timeZone: 'America/Sao_Paulo', nextAt: new Date('2026-12-23T02:00:00.000Z') });
      const search = await searchFor(tx, client);
      for (let count = 0; count < 4; count += 1) await found(tx, search, new Date('2026-12-22T12:00:00.000Z'));
      const at = (time: string) => dispatchTasks(tx, quiet(), new Date(time));
      expect(await at('2026-12-23T01:59:59.999Z')).toMatchObject({ due: 0 });
      // Past midnight on its clocks, its tasks are still those of the 22nd.
      expect(await at('2026-12-23T03:30:00.000Z')).toMatchObject({ due: 1, finds: 1 });
      expect(await tasksOf(tx, client.id, '2026-12-22')).toHaveLength(1);
      expect(await nextOf(tx, client.id)).toEqual(new Date('2026-12-24T02:00:00.000Z'));
      // Down over two days, it picks for the last alone.
      const late = captureLogs();
      expect(await dispatchTasks(tx, late.logger, new Date('2026-12-25T12:00:00.000Z'))).toMatchObject({ due: 1, finds: 1 });
      expect(late.lines().filter(({ level }) => level === 40)).toEqual([expect.objectContaining({ clientId: client.id, from: '2026-12-24T02:00:00.000Z', to: '2026-12-25T02:00:00.000Z' })]);
      expect((await daysOf(tx, client.id)).map(({ day }) => day)).toEqual(['2026-12-22', '2026-12-24']);
      // Its hour moved within a day it had its tasks.
      await tx.update(clients).set({ hour: 23, nextAt: new Date('2026-12-25T02:30:00.000Z') }).where(eq(clients.id, client.id));
      const logs = captureLogs();
      expect(await dispatchTasks(tx, logs.logger, new Date('2026-12-25T02:30:00.000Z'))).toMatchObject({ due: 1, finds: 0 });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, clientId: client.id, day: '2026-12-24' }));
      expect(await nextOf(tx, client.id)).toEqual(new Date('2026-12-26T02:00:00.000Z'));
    }));

  it('locks the workspace before the client, as deleting an account does', async () => {
    const picker = appConnection('clientsearch-tasks-lock');
    const owner = await newOwner(db);
    // Not due, so no other test's dispatch reaches it.
    const client = await newClient(db, owner, { nextAt: new Date('2460-01-01T00:00:00.000Z') });
    let picking!: Promise<unknown>;
    try {
      await db.transaction(async tx => {
        await tx.select().from(workspaces).where(eq(workspaces.id, owner.workspaceId)).for('update');
        picking = pickTasks(picker.db, quiet(), client.id, client.nextAt);
        await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-tasks-lock', workspaces), { timeout: 4000 }).toBe(1);
        await tx.select().from(clients).where(eq(clients.id, client.id)).for('update', { noWait: true });
        await tx.delete(workspaces).where(eq(workspaces.id, owner.workspaceId));
      });
      expect(await picking).toEqual({ messages: 0, finds: 0 });
    } finally {
      await picker.pool.end();
    }
  });

  it('records a day with nothing good enough, and sends nothing', () =>
    unseen(db, async tx => {
      const owner = await newOwner(tx);
      const client = await newClient(tx, owner, { email: true });
      await found(tx, await searchFor(tx, client), after(NINE, -1), { score: 10 });
      expect(await dispatchTasks(tx, quiet(), NINE)).toEqual({ due: 1, messages: 0, finds: 0, failures: [] });
      expect(await daysOf(tx, client.id)).toEqual([{ day: '2026-12-22', wanted: 2, picked: 0 }]);
      expect(await messagesOf(tx, owner.workspaceId)).toEqual([]);
    }));

  it('queues a look for the ordinary posts that go before the tasks of stealth mode, once for each client, community and day', () =>
    unseen(db, async tx => {
      const owner = await newOwner(tx);
      const { workspaceId } = owner;
      const search = await searchFor(tx, await newClient(tx, owner, { tasksPerDay: 4 }));
      const [pools, onX] = [await joinAt(tx, workspaceId), await joinAt(tx, workspaceId, 'https://x.com/ana/status/1')];
      await setRatio(tx, quiet(), { workspaceId, platform: 'x.com', ratio: 2 });
      const add = async (communityId: string | null) => tx.update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.findId, await found(tx, search, after(NINE, -1))));
      const queued = async () => (await tx.select({ payload: jobs.payload, runAt: jobs.runAt }).from(jobs).where(eq(jobs.kind, TASK_POSTS_JOB))).map(({ payload, runAt }) => ({ ...(payload as { workspaceId: string; communityId: string; needed: number }), runAt })).filter(job => job.workspaceId === workspaceId);
      await add(pools);
      await dispatchTasks(tx, quiet(), NINE);
      expect(await queued()).toEqual([]);
      await setStealth({ db: tx, logger: quiet(), now: NINE }, workspaceId, true);
      for (const community of [pools, pools, onX, null]) await add(community);
      const next = after(NINE, DAY_MS);
      const other = await searchFor(tx, await newClient(tx, owner, { name: 'Best', nextAt: next }));
      await tx.update(workspaceFinds).set({ communityId: pools }).where(eq(workspaceFinds.findId, await found(tx, other, after(NINE, -1))));
      const job = (communityId: string, needed: number, now: Date) => ({ workspaceId, communityId, needed, runAt: after(now, TASK_POSTS_WAIT_MS) });
      const first = [job(onX, 2, next), job(pools, 9, next), job(pools, 18, next)];
      const sorted = async () => (await queued()).sort((a, b) => a.runAt.getTime() - b.runAt.getTime() || a.needed - b.needed);
      await dispatchTasks(tx, quiet(), next);
      expect(await sorted()).toEqual(first);
      const last = after(next, DAY_MS);
      await add(pools);
      await dispatchTasks(tx, quiet(), last);
      expect(await sorted()).toEqual([...first, job(pools, 9, last)]);
    }));

  it('goes on with the next client when one fails, and says which', () =>
    unseen(db, async tx => {
      const broken = await newClient(tx, await newOwner(tx), { timeZone: 'Nowhere', nextAt: after(NINE, -1) });
      const client = await newClient(tx, await newOwner(tx));
      await found(tx, await searchFor(tx, client), after(NINE, -1));
      const logs = captureLogs();
      await expect(dispatchAlerts(tx, logs.logger, NINE)).rejects.toThrow(/^1 of \d+ alerts could not be queued$/);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Alert could not be queued', channel: 'tasks', clientId: broken.id }));
      expect(logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Alerts dispatched', clients: 2, tasks: 1, failed: 1 }));
      expect(await tasksOf(tx, client.id, '2026-12-22')).toHaveLength(1);
    }));
});

describe('the message of a client’s tasks', () => {
  const BOT = { mode: 'hosted' as const, appKeys: { telegram: { botToken: TEST_BOT_TOKEN } }, sealKey: Buffer.alloc(32, 6) };

  /** Runs checks on an owner with a device and a chat, whose client gets two tasks of its three finds. */
  const told = (overrides: Partial<typeof clients.$inferInsert>, check: (given: { tx: Queryable; owner: Owned; client: typeof clients.$inferSelect; tasks: string[]; phone: ReturnType<typeof newPushBrowser>; send: () => Promise<void> }) => Promise<void>) =>
    unseen(db, async tx => {
      const owner = await newOwner(tx);
      const { session } = await createSession(tx, quiet(), owner.userId, 'signed_in', NINE);
      const phone = newPushBrowser(service.origin);
      service.respond(phone.path, () => ({ status: 201 }));
      await saveDevice(tx as typeof db, quiet(), session, null, phone.subscription, NINE);
      await tx.insert(telegramChats).values({ userId: owner.userId, chatId: 42, createdAt: NINE });
      const client = await newClient(tx, owner, { notify: true, email: true, ...overrides });
      const search = await searchFor(tx, client);
      // From before the device and the chat were turned on, which counts for a search's alerts alone.
      for (const score of [80, 90, 85]) await found(tx, search, after(NINE, -HOUR_MS), { score, title: `Pool ${score}` });
      await dispatchTasks(tx, quiet(), NINE);
      const send = async () => {
        const context = { logger: quiet(), now: NINE, signal: new AbortController().signal };
        const ids = (await messagesOf(tx, owner.workspaceId)).map(({ id }) => id);
        const mine = (await tx.select().from(jobs).where(inArray(jobs.kind, [EMAIL_JOB, PUSH_JOB, TELEGRAM_JOB]))).filter(job => ids.includes((job.payload as { notificationId: string }).notificationId));
        for (const job of mine) {
          const claimed: ClaimedJob = { ...job, attempt: 1, lockedBy: 'tasks-test', lockedUntil: NINE };
          if (job.kind === EMAIL_JOB) await sendAlert(tx as typeof db, { mailer: createMailer(catcher.url, 'ClientSearch <alerts@clientsearch.example>', quiet()), origin: ORIGIN }, job.payload, { ...context, job: claimed });
          else if (job.kind === PUSH_JOB) await sendPush(tx as typeof db, TEST_PUSH, job.payload, context);
          else await sendTelegram(tx, { endpoint: service.origin, keys: BOT }, ORIGIN, job.payload, { ...context, job: claimed });
        }
      };
      await check({ tx, owner, client, tasks: await tasksOf(tx, client.id, '2026-12-22'), phone, send });
    });

  it('comes once on each channel with that day’s tasks', async () => {
    answerAsTelegram(service);
    await told({}, async ({ tx, owner, client, tasks, phone, send }) => {
      const messages = await messagesOf(tx, owner.workspaceId);
      expect(messages.map(({ channel, clientId, searchId }) => [channel, clientId, searchId])).toEqual([['email', client.id, null], ['push', client.id, null], ['telegram', client.id, null]]);
      for (const { id } of messages) expect((await tx.select({ id: notificationFinds.findId }).from(notificationFinds).where(eq(notificationFinds.notificationId, id))).map(row => row.id).sort()).toEqual(tasks);
      await send();
      const [mail, ...more] = catcher.messages().filter(each => each.to.includes(owner.email));
      expect(more).toEqual([]);
      expect(mail).toMatchObject({ subject: '2 sales tasks today: Acme' });
      const pushed = service.received().filter(request => request.path === phone.path);
      expect(pushed).toHaveLength(1);
      expect(phone.read(pushed[0]!)).toMatchObject({ title: '2 sales tasks today: Acme', path: `/app/clients/${client.id}` });
      expect(JSON.stringify(service.received().map(request => request.body))).toContain('2 sales tasks today: Acme');
      expect((await messagesOf(tx, owner.workspaceId)).map(({ sentAt }) => sentAt)).toEqual([NINE, NINE, NINE]);
      // The next day's pick has only the third left, and tells of that alone.
      expect(await dispatchTasks(tx, quiet(), after(NINE, DAY_MS))).toMatchObject({ messages: 3, finds: 1 });
    });
  });

  it('says on each channel how much goes first in stealth mode', async () => {
    answerAsTelegram(service);
    await told({}, async ({ tx, owner, tasks, phone, send }) => {
      const communityId = await joinAt(tx, owner.workspaceId);
      await tx.update(workspaceFinds).set({ communityId }).where(inArray(workspaceFinds.findId, tasks));
      await setStealth({ db: tx, logger: quiet(), now: NINE }, owner.workspaceId, true);
      const before = service.received().length;
      await send();
      const FIRST = 'Stealth mode: do 9 ordinary interactions in r/pools before your next sales reply there.';
      expect(catcher.messages().find(each => each.to.includes(owner.email))!.text).toContain(FIRST);
      const received = service.received().slice(before);
      const pushed = received.find(request => request.path === phone.path)!;
      expect((phone.read(pushed) as { body: string }).body.split('\n')[0]).toBe(FIRST);
      expect(JSON.stringify(received.filter(request => request !== pushed).map(request => request.body))).toContain(FIRST);
    });
  });

  it('is only on the channels the client uses, and none its owner has nothing for', async () => {
    const channels = async (overrides: Partial<typeof clients.$inferInsert>) => {
      let used: string[] = [];
      await told(overrides, async ({ tx, owner }) => {
        used = (await messagesOf(tx, owner.workspaceId)).map(({ channel }) => channel);
      });
      return used;
    };
    expect(await channels({ notify: false })).toEqual(['email']);
    expect(await channels({ email: false })).toEqual(['push', 'telegram']);
    await unseen(db, async tx => {
      const owner = await newOwner(tx);
      const client = await newClient(tx, owner, { notify: true });
      await found(tx, await searchFor(tx, client), after(NINE, -1));
      const logs = captureLogs();
      expect(await dispatchTasks(tx, logs.logger, NINE)).toEqual({ due: 1, messages: 0, finds: 1, failures: [] });
      expect(logs.lines().filter(({ level }) => level === 40)).toEqual([expect.objectContaining({ clientId: client.id, day: '2026-12-22', tasks: 1 })]);
      expect(await messagesOf(tx, owner.workspaceId)).toEqual([]);
    });
  });

  it('reaches an owner with only a chat or only a device', async () => {
    for (const chat of [true, false]) {
      await unseen(db, async tx => {
        const owner = await newOwner(tx);
        expect(await isReachable(tx, owner.workspaceId, NINE)).toBe(false);
        if (chat) await tx.insert(telegramChats).values({ userId: owner.userId, chatId: 42, createdAt: NINE });
        else await saveDevice(tx as typeof db, quiet(), (await createSession(tx, quiet(), owner.userId, 'signed_in', NINE)).session, null, newPushBrowser(service.origin).subscription, NINE);
        expect(await isReachable(tx, owner.workspaceId, NINE)).toBe(true);
        await found(tx, await searchFor(tx, await newClient(tx, owner, { notify: true })), after(NINE, -1));
        await dispatchTasks(tx, quiet(), NINE);
        expect((await messagesOf(tx, owner.workspaceId)).map(({ channel }) => channel)).toEqual([chat ? 'telegram' : 'push']);
      });
    }
  });

  it('goes out on the channels still on when another was turned off meanwhile', async () => {
    answerAsTelegram(service);
    for (const [off, sent] of [['email', ['push', 'telegram']], ['notify', ['email']]] as const) {
      await told({}, async ({ tx, owner, client, send }) => {
        await tx.update(clients).set({ [off]: false }).where(eq(clients.id, client.id));
        await send();
        expect((await messagesOf(tx, owner.workspaceId)).map(({ channel, sentAt }) => [channel, sentAt])).toEqual(sent.map(channel => [channel, NINE]));
      });
    }
  });

  it('is dropped when its channel was turned off or its client deleted before it went out', async () => {
    for (const change of ['off', 'deleted'] as const) {
      await told({}, async ({ tx, owner, client, phone, send }) => {
        const received = service.received().length;
        if (change === 'off') await tx.update(clients).set({ notify: false, email: false }).where(eq(clients.id, client.id));
        else await tx.delete(clients).where(eq(clients.id, client.id));
        await send();
        expect(await messagesOf(tx, owner.workspaceId)).toEqual([]);
        expect(service.received()).toHaveLength(received);
        expect(service.received().filter(request => request.path === phone.path)).toEqual([]);
        expect(catcher.messages().filter(each => each.to.includes(owner.email))).toEqual([]);
        // The finds stay in the inbox.
        expect(await tx.$count(workspaceFinds, eq(workspaceFinds.workspaceId, owner.workspaceId))).toBe(3);
      });
    }
  });

  it('is named with its client when its email could not be sent', () =>
    told({}, async ({ tx, owner, client }) => {
      await tx.update(notifications).set({ failedAt: NINE }).where(and(eq(notifications.clientId, client.id), eq(notifications.channel, 'email')));
      expect(await failedEmails(tx, quiet(), owner.workspaceId, NINE)).toEqual(new Map([[client.id, NINE]]));
    }));
});
