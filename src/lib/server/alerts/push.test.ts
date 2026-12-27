import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PushMessage } from '../../push-message.js';
import { createSession, SESSION_LIFETIME_MS } from '../auth/sessions.js';
import { jobs, memberships, MOST_TASKS, notificationFinds, notifications, pushDevices, searches, workspaceFinds } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { found, newOwner, NO_EMAILS, TEST_PUSH, type Owned } from '../testing/alerts.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { newPushBrowser, senderOf } from '../testing/push-browser.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { saveDevice } from './devices.js';
import { dispatchPushes } from './dispatch.js';
import { PUSH_ATTEMPTS, PUSH_JOB, pushMessage, sendPush } from './push.js';

const { db, pool } = appConnection();
let service: SearchStandIn;
beforeAll(async () => {
  service = await startSearchStandIn();
});
afterAll(async () => {
  await service.close();
  await pool.end();
});

// Dispatching reaches every search whose owner has a device that is signed in, so each test runs once the sign-ins of
// the one before it are over, in the 2100s: after those of every other file, and before the 2200s, where the email
// tests dispatch every alert.
let clock = Date.UTC(2100, 0, 1);
const nextNow = () => new Date((clock += SESSION_LIFETIME_MS + 10 * DAY_MS));
const after = (time: Date, ms: number) => new Date(time.getTime() + ms);
const quiet = () => captureLogs().logger;

/** A search that notifies its owner's devices of finds from `since` on. */
async function notifying({ workspaceId }: Owned, since: Date, overrides: Partial<typeof searches.$inferInsert> = {}) {
  const [search] = await db
    .insert(searches)
    .values({ workspaceId, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', notifySince: since, ...overrides })
    .returning();
  return search!;
}

/** Signs a user in on a browser that takes notifications. */
async function device({ userId }: Pick<Owned, 'userId'>, now: Date) {
  const { session } = await createSession(db, quiet(), userId, 'signed_in', now);
  const browser = newPushBrowser(service.origin);
  await saveDevice(db, quiet(), session, null, browser.subscription, now);
  const row = async () => (await db.select().from(pushDevices).where(eq(pushDevices.sessionId, session.id)))[0];
  return { ...browser, id: (await row())!.id, row, received: () => service.received().filter(request => request.path === browser.path) };
}

const pushesOf = (workspaceId: string) => db.select().from(notifications).where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.channel, 'push'))).orderBy(notifications.createdAt);
const toldIn = async (notificationId: string) => (await db.select({ findId: notificationFinds.findId }).from(notificationFinds).where(eq(notificationFinds.notificationId, notificationId))).map(row => row.findId).sort();
const jobsOf = async (notificationId: string) => (await db.select().from(jobs).where(eq(jobs.kind, PUSH_JOB))).filter(job => (job.payload as { notificationId: string }).notificationId === notificationId);

describe('dispatchPushes', () => {
  it('queues one notification of all a search’s new finds for each device its owner is signed in on, once', async () => {
    const now = nextNow();
    const owner = await newOwner(db);
    const search = await notifying(owner, now, { minScore: 80, minBudgets: [{ amount: 50, currency: 'USD', unit: 'design' }] });
    const [phone, laptop] = [await device(owner, now), await device(owner, after(now, 1))];
    // One that ended, one whose sign-in is over by then, and one of a member who owns another workspace.
    const [ended, member] = [await device(owner, now), await newOwner(db)];
    await device(owner, after(now, -SESSION_LIFETIME_MS + HOUR_MS));
    await db.update(pushDevices).set({ endedAt: now }).where(eq(pushDevices.id, ended.id));
    await db.insert(memberships).values({ workspaceId: owner.workspaceId, userId: member.userId, role: 'member' });
    await device(member, now);
    const [one, two] = [await found(db, search, now), await found(db, search, after(now, 5), { score: 80, pays: [50, 'design'] })];
    await found(db, search, after(now, 5), { score: 79 });
    await found(db, search, after(now, 5), { pays: [49, 'design'] });
    await found(db, search, after(now, 5), { status: 'opened' });
    const due = after(now, HOUR_MS);
    const logs = captureLogs();
    expect(await dispatchPushes(db, logs.logger, due)).toEqual({ due: 1, messages: 1, finds: 2, failures: [] });
    const [notification, ...more] = await pushesOf(owner.workspaceId);
    expect(more).toEqual([]);
    expect(notification).toMatchObject({ searchId: search.id, createdAt: due, sentAt: null });
    expect(await toldIn(notification!.id)).toEqual([one, two].sort());
    const queued = await jobsOf(notification!.id);
    expect(queued.map(job => (job.payload as { deviceId: string }).deviceId).sort()).toEqual([phone.id, laptop.id].sort());
    for (const job of queued) expect(job).toMatchObject({ runAt: due, maxAttempts: PUSH_ATTEMPTS, status: 'queued' });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Notification queued', notificationId: notification!.id, finds: 2, devices: 2 }));
    expect(await dispatchPushes(db, quiet(), after(due, 60_000))).toMatchObject({ messages: 0 });
  });

  it('tells of no find from before the search notified or its first device was turned on', async () => {
    const now = nextNow();
    const [early, late] = [await newOwner(db), await newOwner(db)];
    await device(early, now);
    await device(late, after(now, 10));
    const [searchOn, deviceOn] = [await notifying(early, after(now, 10)), await notifying(late, now)];
    for (const search of [searchOn, deviceOn]) await found(db, search, after(now, 9));
    expect(await dispatchPushes(db, quiet(), after(now, 20))).toMatchObject({ messages: 0 });
    const both = [await found(db, searchOn, after(now, 10)), await found(db, deviceOn, after(now, 10))];
    expect(await dispatchPushes(db, quiet(), after(now, 30))).toMatchObject({ messages: 2, finds: 2 });
    expect([await toldIn((await pushesOf(early.workspaceId))[0]!.id), await toldIn((await pushesOf(late.workspaceId))[0]!.id)]).toEqual(both.map(id => [id]));
  });

  it('leaves alone a search that is paused or notifies nobody, and one whose owner has no device', async () => {
    const now = nextNow();
    const [owner, deviceless] = [await newOwner(db), await newOwner(db)];
    await device(owner, now);
    for (const search of [await notifying(owner, now, { pausedAt: now }), await notifying(owner, now, { notifySince: null }), await notifying(deviceless, now)]) await found(db, search, now);
    expect(await dispatchPushes(db, quiet(), now)).toEqual({ due: 0, messages: 0, finds: 0, failures: [] });
  });

  it('never tells of a find twice, whatever comes when and however many workers dispatch at once', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ finds: fc.nat({ max: 4 }), wait: fc.integer({ min: 1, max: 40 }) }), { minLength: 1, maxLength: 5 }), async steps => {
        let now = nextNow();
        const owner = await newOwner(db);
        await device(owner, now);
        const search = await notifying(owner, now);
        const all: string[] = [];
        for (const step of steps) {
          for (let count = 0; count < step.finds; count += 1) all.push(await found(db, search, now));
          now = after(now, step.wait * 60_000);
          for (const { failures } of await Promise.all([dispatchPushes(db, quiet(), now), dispatchPushes(db, quiet(), now)])) expect(failures).toEqual([]);
        }
        await dispatchPushes(db, quiet(), after(now, HOUR_MS));
        const told = await Promise.all((await pushesOf(owner.workspaceId)).map(({ id }) => toldIn(id)));
        expect(told.flat().sort()).toEqual(all.sort());
        expect(told).not.toContainEqual([]);
      }),
      { numRuns: 25 }
    );
  }, 30_000);
});

describe('sendPush', () => {
  /** A queued notification of these finds of a new search, best first, for one device. */
  async function queued(titles: readonly string[] = ['Need a pool']) {
    const now = nextNow();
    const owner = await newOwner(db);
    const [search, phone] = [await notifying(owner, now), await device(owner, now)];
    const ids = [];
    for (const [at, title] of titles.entries()) ids.push(await found(db, search, now, { title, score: 90 - at }));
    await dispatchPushes(db, quiet(), now);
    const [notification] = await pushesOf(owner.workspaceId);
    const send = (logs = captureLogs(), signal = new AbortController().signal, deviceId = phone.id) => sendPush(db, TEST_PUSH, { notificationId: notification!.id, deviceId }, { logger: logs.logger, now: after(now, 1_000), signal });
    const stored = async () => (await pushesOf(owner.workspaceId))[0]!;
    return { now, owner, search, phone, ids, id: notification!.id, send, stored };
  }

  it('sends one find so that only the device can read it, signed by the app, and records that it was sent', async () => {
    const { now, search, phone, ids, id, send, stored } = await queued();
    await db.update(pushDevices).set({ failedAt: now }).where(eq(pushDevices.id, phone.id));
    service.answer(phone.path, { status: 201 });
    const logs = captureLogs();
    await send(logs);
    const [request, ...more] = phone.received();
    expect(more).toEqual([]);
    expect(phone.read(request!)).toEqual({ title: 'Need a pool', body: 'Score 90 · example.com · Pools', path: `/app/finds/${ids[0]}`, tag: id });
    expect(() => newPushBrowser(service.origin).read(request!)).toThrow();
    expect(request).toMatchObject({ method: 'POST', headers: { ttl: '86400', urgency: 'high', 'content-encoding': 'aes128gcm' } });
    const { claims, publicKey } = senderOf(request!);
    expect(publicKey).toBe(TEST_PUSH.publicKey);
    expect(claims).toMatchObject({ aud: service.origin, sub: 'mailto:alerts@clientsearch.example' });
    expect(await stored()).toMatchObject({ sentAt: after(now, 1_000), failedAt: null });
    expect(await phone.row()).toMatchObject({ failedAt: null, endedAt: null });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Notification sent', notificationId: id, deviceId: phone.id, searchId: search.id, finds: 1 }));
    for (const secret of [phone.path, ...Object.values(phone.subscription.keys), 'Need a pool']) expect(logs.raw()).not.toContain(secret);
  });

  it('sends several finds as one, without those seen since, and keeps the time the first device had it', async () => {
    const { now, owner, search, phone, ids, id, send, stored } = await queued(['Best', 'Second', 'Third']);
    const laptop = await device(owner, now);
    await db.update(workspaceFinds).set({ status: 'opened' }).where(eq(workspaceFinds.findId, ids[0]!));
    for (const each of [phone, laptop]) service.answer(each.path, { status: 201 });
    await send();
    expect(phone.read(phone.received()[0]!)).toEqual({ title: '2 new finds: Pools', body: 'Best: Second', path: `/app?search=${search.id}`, tag: id });
    await sendPush(db, TEST_PUSH, { notificationId: id, deviceId: laptop.id }, { logger: quiet(), now: after(now, 9_000), signal: new AbortController().signal });
    expect(laptop.received()).toHaveLength(1);
    expect((await stored()).sentAt).toEqual(after(now, 1_000));
  });

  it('drops one whose finds were all seen or saved, whose search is paused, notifies no more or only of later finds, or whose device was turned off or ended', async () => {
    const changes: ((made: Awaited<ReturnType<typeof queued>>) => Promise<unknown>)[] = [
      ({ owner, now }) => db.update(workspaceFinds).set({ savedAt: now }).where(eq(workspaceFinds.workspaceId, owner.workspaceId)),
      ({ owner }) => db.update(workspaceFinds).set({ status: 'opened' }).where(eq(workspaceFinds.workspaceId, owner.workspaceId)),
      ({ search, now }) => db.update(searches).set({ pausedAt: now }).where(eq(searches.id, search.id)),
      ({ search }) => db.update(searches).set({ notifySince: null }).where(eq(searches.id, search.id)),
      // Turned off and on again meanwhile.
      ({ search, now }) => db.update(searches).set({ notifySince: after(now, 1) }).where(eq(searches.id, search.id)),
      ({ search }) => db.delete(searches).where(eq(searches.id, search.id)),
      ({ phone }) => db.delete(pushDevices).where(eq(pushDevices.id, phone.id)),
      ({ phone, now }) => db.update(pushDevices).set({ endedAt: now }).where(eq(pushDevices.id, phone.id))
    ];
    for (const change of changes) {
      const made = await queued();
      await change(made);
      const logs = captureLogs();
      await made.send(logs);
      expect(made.phone.received()).toEqual([]);
      expect(logs.lines()).toEqual([expect.objectContaining({ level: 30, msg: 'Notification dropped: its device, search, client or watch is gone, paused or turned off, or what it tells of was seen or came before it was turned on', notificationId: made.id })]);
      expect(await made.stored()).toBeOneOf([undefined, expect.objectContaining({ sentAt: null })]);
    }
  });

  it('tells of the finds of a paused search once it runs again, unless a device had them already', async () => {
    for (const had of [false, true]) {
      const { now, owner, search, phone, ids, send, stored } = await queued();
      service.answer(phone.path, { status: 201 });
      if (had) await send();
      const pause = (pausedAt: Date | null) => db.update(searches).set({ pausedAt }).where(eq(searches.id, search.id));
      await pause(now);
      await send();
      await pause(null);
      expect(await dispatchPushes(db, quiet(), after(now, HOUR_MS))).toMatchObject({ messages: had ? 0 : 1 });
      expect(await pushesOf(owner.workspaceId)).toHaveLength(1);
      expect(await toldIn((await stored()).id)).toEqual(ids);
      expect(phone.received()).toHaveLength(had ? 1 : 0);
    }
  });

  it('keeps an address that a push service repeats in its answer out of the logs, and only the start of a long one', async () => {
    const { phone, send } = await queued();
    service.answer(phone.path, { status: 500, body: `The requested URL <code>${phone.path}</code> was not found. ${'word '.repeat(500)}` });
    const logs = captureLogs();
    await expect(send(logs)).rejects.toThrow('answered 500');
    expect(logs.raw()).not.toContain(phone.path.split('/').at(-1));
    const { body } = logs.lines().find(line => line.msg === 'Push service refused a notification') as { body: string };
    expect(body).toMatch(/^The requested URL <code>\/push\/\[…\]<\/code> was not found\. word /);
    expect(body).toHaveLength(500);
  });

  it('ends a device whose service says it is gone, and queues nothing more for it', async () => {
    for (const status of [404, 410]) {
      const { now, search, phone, send, stored } = await queued();
      service.answer(phone.path, { status, body: 'unsubscribed' });
      const logs = captureLogs();
      await send(logs);
      expect(await phone.row()).toMatchObject({ endedAt: after(now, 1_000), failedAt: null });
      expect(await stored()).toMatchObject({ sentAt: null });
      expect(logs.lines().filter(line => line.level === 40)).toEqual([expect.objectContaining({ msg: 'Push service refused a notification', status, body: 'unsubscribed' }), expect.objectContaining({ msg: 'Device takes no more notifications; its user is told to turn them on again', deviceId: phone.id })]);
      await found(db, search, after(now, 2_000));
      expect(await dispatchPushes(db, quiet(), after(now, 3_000))).toMatchObject({ messages: 0 });
    }
  });

  it('goes by the answer’s status also when the rest of the answer breaks off', async () => {
    const { now, phone, send } = await queued();
    service.answer(phone.path, { status: 410, body: 'unsubscribed', cutBody: true });
    const logs = captureLogs();
    await send(logs);
    expect(await phone.row()).toMatchObject({ endedAt: after(now, 1_000), failedAt: null });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Push service refused a notification', status: 410, body: null, err: expect.anything() }));
  });

  it('fails, to be tried again, when the service refuses it, sends it elsewhere or cannot be reached, and says so on the device', async () => {
    const elsewhere = newPushBrowser(service.origin);
    const answers = [{ status: 500, body: 'busy' }, { status: 429 }, { status: 307, headers: { location: `${service.origin}${elsewhere.path}` } }];
    for (const answer of answers) {
      const { now, phone, send, stored } = await queued();
      service.answer(phone.path, answer);
      const logs = captureLogs();
      await expect(send(logs)).rejects.toThrow(`The push service ${new URL(service.origin).host} answered ${answer.status}`);
      expect(await phone.row()).toMatchObject({ failedAt: after(now, 1_000), endedAt: null });
      expect(await stored()).toMatchObject({ sentAt: null });
      expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Notification not sent', deviceId: phone.id });
      service.answer(phone.path, { status: 201 });
      await send();
      expect(await phone.row()).toMatchObject({ failedAt: null });
    }
    expect(service.received().filter(request => request.path === elsewhere.path)).toEqual([]);

    const { phone, send } = await queued();
    await db.update(pushDevices).set({ endpoint: `http://127.0.0.1:1${phone.path}` }).where(eq(pushDevices.id, phone.id));
    await expect(send()).rejects.toThrow('The push service 127.0.0.1:1 could not be reached');
  });

  it('stops when the worker does', async () => {
    const { phone, send } = await queued();
    service.answer(phone.path, { status: 201, delayMs: 5_000 });
    const stopping = new AbortController();
    const sending = expect(send(captureLogs(), stopping.signal)).rejects.toThrow('could not be reached');
    await expect.poll(phone.received).toHaveLength(1);
    stopping.abort(new Error('worker stopping'));
    await sending;
    // The service had no part in that.
    expect(await phone.row()).toMatchObject({ failedAt: null });
  });

  it('is what the worker does with the job', async () => {
    const { now, id, phone } = await queued();
    service.answer(phone.path, { status: 201 });
    const [job] = await jobsOf(id);
    const runner = { keys: { mode: 'hosted' as const, appKeys: {}, sealKey: Buffer.alloc(32) }, endpoints: {} as never, sources: {} as never, claude: '', camera: '' };
    await jobHandlers(db, runner, NO_EMAILS, null)[PUSH_JOB]!(job!.payload, { job: job as never, logger: quiet(), now, signal: new AbortController().signal });
    expect(phone.received()).toHaveLength(1);
  });
});

/** What goes first in a community with as long a name as there is. */
const LONG_FIRST = [{ key: 'reddit.com/r/n', name: `LinkedIn group ${'n'.repeat(100)}`, left: 50 }];

describe('pushMessage', () => {
  it('names a find without a title by its summary, and cuts what is too long between characters', () => {
    const find = { id: 'f', title: null, summary: 'Wants a pool.', site: 'reddit.com', score: 88 };
    const titled = (title: string) => pushMessage('t', { id: 's', name: 'Pools', client: false, first: [] }, [{ ...find, title }]).title;
    expect(pushMessage('t', { id: 's', name: 'Pools', client: false, first: [] }, [find]).title).toBe('Wants a pool.');
    expect(titled('a'.repeat(200))).toBe('a'.repeat(200));
    expect(titled('🏊'.repeat(201))).toBe(`${'🏊'.repeat(199)}…`);
  });

  it('lists every sales task of a client’s day, and opens its tasks', () => {
    const task = (id: string) => ({ id, title: `Pool ${id}`, summary: 'Wants a pool.', site: 'reddit.com', score: 88 });
    const client = { id: 'c', name: 'Acme', client: true, first: [] };
    expect(pushMessage('t', client, [task('1'), task('2')])).toEqual({ title: '2 sales tasks today: Acme', body: '1. Pool 1\n2. Pool 2', path: '/app/clients/c', tag: 't' });
    expect(pushMessage('t', client, [task('1')])).toEqual({ title: 'Pool 1', body: 'Sales task · Score 88 · reddit.com · Acme', path: '/app/finds/1', tag: 't' });
  });

  it('says first how much goes before the tasks in stealth mode', () => {
    const task = (id: string) => ({ id, title: `Pool ${id}`, summary: 'Wants a pool.', site: 'reddit.com', score: 88 });
    const client = (...first: { key: string; name: string; left: number }[]) => ({ id: 'c', name: 'Acme', client: true, first });
    expect(pushMessage('t', client({ key: 'reddit.com/r/pools', name: 'r/pools', left: 4 }, { key: 'x.com', name: 'X', left: 5 }), [task('1'), task('2')]).body).toBe('Stealth mode: do 9 ordinary interactions across 2 places first. That opens one sales reply in each.\n1. Pool 1\n2. Pool 2');
    expect(pushMessage('t', client({ key: 'x.com', name: 'X', left: 1 }), [task('1')]).body).toBe('Sales task · Score 88 · reddit.com · Acme\nStealth mode: do 1 ordinary interaction on X before your next sales reply there.');
  });

  it('fits a day of tasks whose titles hold control characters, which take six bytes each when they are sent', () => {
    const told = Array.from({ length: MOST_TASKS }, (_each, at) => ({ id: `${at}`, title: 'Pool'.split('').join('\u0001'.repeat(100)), summary: '', site: 'reddit.com', score: 88 }));
    const message = pushMessage('t', { id: 'c', name: 'Acme', client: true, first: [] }, told);
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(3_900);
    expect(message.body).toMatch(/^1\. P o o l\n2\. P o o l\n/);
  });

  it('always fits in what a push service takes, whatever the finds and the search are called', async () => {
    const text = (maxLength: number) => fc.string({ unit: 'binary', maxLength, size: 'max' });
    await fc.assert(
      fc.property(fc.array(fc.record({ id: fc.uuid(), title: fc.option(text(2_000)), summary: text(2_000), site: fc.domain(), score: fc.nat({ max: 100 }) }), { minLength: 1, maxLength: MOST_TASKS, size: 'max' }), text(100), fc.boolean(), (told, name, client) => {
        const message: PushMessage = pushMessage('tag', { id: 'search', name, client, first: client ? LONG_FIRST : [] }, told);
        expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(3_900);
      }),
      {
        // Such long texts take minutes to shrink.
        endOnFailure: true,
        // The longest there is: a day's most tasks, with nothing but characters of four bytes, and a name of ones that JSON escapes.
        examples: [[Array.from({ length: MOST_TASKS }, () => ({ id: '00000000-0000-4000-8000-000000000000', title: '😀'.repeat(200), summary: 'A pool', site: 'reddit.com', score: 90 })), '\u0001'.repeat(100), true]]
      }
    );
  });
});
