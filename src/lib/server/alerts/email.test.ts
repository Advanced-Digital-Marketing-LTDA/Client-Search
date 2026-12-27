import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSession } from '../auth/sessions.js';
import { createUser } from '../auth/users.js';
import { setStealth } from '../communities.js';
import type { Queryable } from '../db/client.js';
import { finds, findScores, jobs, memberships, notificationFinds, notifications, searches, telegramChats, users, workspaceFinds } from '../db/schema.js';
import { ALERTS_JOB, builtInSchedules, jobHandlers } from '../jobs/kinds.js';
import { failAbandonedJobs, failJob, type ClaimedJob } from '../jobs/queue.js';
import { createMailer, MailNotSent } from '../mail/mailer.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { ORIGIN, uniqueEmail } from '../testing/auth.js';
import { joinAt } from '../testing/communities.js';
import { appConnection } from '../testing/database.js';
import { newFind } from '../testing/finds.js';
import { earlierEachTime, unseen } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { linkIn, startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { found as foundIn, newOwner as newOwnerIn, NO_EMAILS, type FoundFields, type Owned } from '../testing/alerts.js';
import { newPushBrowser } from '../testing/push-browser.js';
import { saveDevice } from './devices.js';
import { dispatchAlerts } from './dispatch.js';
import { EMAIL_JOB, failedEmails, MOST_AT_ONCE, sendAlert, type EmailSettings } from './email.js';
import type { EmailSchedule } from './schedule.js';
import { SEND_ATTEMPTS } from './send.js';
import { emailFields, emailScheduleOf, pauseEmails, senderOfEmailKey, stopEmails } from './settings.js';

const { db, pool } = appConnection();
let catcher: MailCatcher;
let alerts: EmailSettings;
beforeAll(async () => {
  catcher = await startMailCatcher();
  alerts = { mailer: createMailer(catcher.url, 'ClientSearch <alerts@clientsearch.example>', captureLogs().logger), origin: ORIGIN };
});
afterAll(async () => {
  await catcher.close();
  await pool.end();
});

// Dispatching reaches every search whose email is due by its time, so each test runs a month before the one before it;
// this file's rows are in the 2200s, before any other file's emails are due but after today, when the rest are made.
const earlier = earlierEachTime(new Date('2299-12-01T00:00:00.000Z'));
const nextNow = () => {
  for (let day = 0; day < 30; day += 1) earlier();
  return earlier();
};
const after = (time: Date, ms: number) => new Date(time.getTime() + ms);
const quiet = () => captureLogs().logger;

const newOwner = () => newOwnerIn(db);

/** Stores a search that emails its finds on a schedule from `since` on. */
async function emailing(owner: Owned, schedule: EmailSchedule, since: Date, overrides: Partial<typeof searches.$inferInsert> = {}, on: Queryable = db) {
  const [search] = await on
    .insert(searches)
    .values({ workspaceId: owner.workspaceId, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', ...emailFields(schedule, since), ...overrides })
    .returning();
  return search!;
}

const found = (search: { id: string; workspaceId: string }, at: Date, fields?: FoundFields) => foundIn(db, search, at, fields);

const notificationsOf = (workspaceId: string) => db.select().from(notifications).where(eq(notifications.workspaceId, workspaceId)).orderBy(asc(notifications.createdAt), asc(notifications.id));
const toldIn = async (notificationId: string) => (await db.select({ findId: notificationFinds.findId }).from(notificationFinds).where(eq(notificationFinds.notificationId, notificationId))).map(row => row.findId);
/** The finds of each email recorded for a workspace, in the order they were recorded. */
const told = async (workspaceId: string) => Promise.all((await notificationsOf(workspaceId)).map(async ({ id }) => (await toldIn(id)).sort()));
const nextAt = async (searchId: string) => (await db.select({ at: searches.emailNextAt }).from(searches).where(eq(searches.id, searchId)))[0]!.at;
const mailsTo = (email: string) => catcher.messages().filter(mail => mail.to.includes(email));
const jobOf = (attempt: number): ClaimedJob => ({ id: randomUUID(), kind: EMAIL_JOB, payload: {}, attempt, maxAttempts: SEND_ATTEMPTS, lockedBy: 'alerts-test', lockedUntil: new Date() });
const send = (notificationId: string, now: Date, { settings = alerts, attempt = 1, logs = captureLogs() }: { settings?: EmailSettings; attempt?: number; logs?: ReturnType<typeof captureLogs> } = {}) =>
  sendAlert(db, settings, { notificationId }, { job: jobOf(attempt), logger: logs.logger, now });

describe('dispatchAlerts', () => {
  it('queues one digest of a due search’s new finds that score enough, came since its emails were turned on and were not opened or saved, and moves on to its next slot', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, { frequency: '1h' }, now, { minScore: 80, minBudgets: [{ amount: 50, currency: 'USD', unit: 'design' }] });
    await found(search, after(now, -1));
    const [atStart, atScore] = [await found(search, now), await found(search, after(now, 1), { score: 80, pays: [50, 'design'] })];
    await found(search, after(now, 1), { pays: [49, 'design'] });
    await found(search, after(now, 1), { score: 79 });
    await found(search, after(now, 1), { status: 'opened' });
    await found(search, after(now, 1), { savedAt: after(now, 2) });
    await dispatchAlerts(db, quiet(), after(now, HOUR_MS - 1));
    expect(await told(owner.workspaceId)).toEqual([]);
    const due = after(now, HOUR_MS);
    const logs = captureLogs();
    expect(await dispatchAlerts(db, logs.logger, due)).toMatchObject({ emails: 1, finds: 2 });
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Alerts dispatched', due: 1, emails: 1, pushes: 0, telegrams: 0, finds: 2, failed: 0 });
    expect(await told(owner.workspaceId)).toEqual([[atStart, atScore].sort()]);
    const [notification] = await notificationsOf(owner.workspaceId);
    expect(notification).toMatchObject({ searchId: search.id, channel: 'email', createdAt: due, attemptedAt: null, sentAt: null, failedAt: null });
    expect(await nextAt(search.id)).toEqual(after(now, 2 * HOUR_MS));
    const [job] = await db.select().from(jobs).where(eq(jobs.dedupeKey, `${EMAIL_JOB}:${notification!.id}`));
    expect(job).toMatchObject({ kind: EMAIL_JOB, payload: { notificationId: notification!.id }, runAt: due, maxAttempts: 12, status: 'queued' });
    // What was emailed once is not again, and with nothing new there is no email.
    await dispatchAlerts(db, quiet(), after(now, 2 * HOUR_MS));
    expect(await told(owner.workspaceId)).toHaveLength(1);
    expect(await nextAt(search.id)).toEqual(after(now, 3 * HOUR_MS));
  });

  it('uses the lowest score a search starts with for one saved without any', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, { frequency: 'immediate' }, now, { minScore: null });
    const enough = await found(search, now, { score: 30 });
    await found(search, now, { score: 29 });
    await dispatchAlerts(db, quiet(), now);
    expect(await told(owner.workspaceId)).toEqual([[enough]]);
  });

  it('emails each find of an immediate search on its own, and more than five at once together', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, { frequency: 'immediate' }, now);
    const few = [];
    for (let count = 0; count < MOST_AT_ONCE; count += 1) few.push(await found(search, now));
    await dispatchAlerts(db, quiet(), now);
    const single = await told(owner.workspaceId);
    expect(single.map(each => each.length)).toEqual([1, 1, 1, 1, 1]);
    expect(single.flat().sort()).toEqual(few.sort());
    const many = [];
    for (let count = 0; count <= MOST_AT_ONCE; count += 1) many.push(await found(search, now));
    await dispatchAlerts(db, quiet(), after(now, 60_000));
    expect((await told(owner.workspaceId)).at(-1)).toEqual(many.sort());
    expect(await told(owner.workspaceId)).toHaveLength(MOST_AT_ONCE + 1);
  });

  it('leaves alone a search that is paused, whose emails are paused or that emails nothing', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const [paused, emailsPaused] = [await emailing(owner, { frequency: 'immediate' }, now, { pausedAt: now }), await emailing(owner, { frequency: 'immediate' }, now, { emailPausedAt: now })];
    const [off] = await db.insert(searches).values({ workspaceId: owner.workspaceId, name: 'Off', phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d' }).returning();
    for (const search of [paused, emailsPaused, off!]) await found(search, now);
    expect(await dispatchAlerts(db, quiet(), now)).toMatchObject({ due: 0 });
    expect(await told(owner.workspaceId)).toEqual([]);
  });

  it('emails what a paused search had waiting once it runs again', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, { frequency: '1h' }, now);
    const waiting = await found(search, now);
    await db.update(searches).set({ pausedAt: now }).where(eq(searches.id, search.id));
    await dispatchAlerts(db, quiet(), after(now, HOUR_MS));
    expect(await told(owner.workspaceId)).toEqual([]);
    await db.update(searches).set({ pausedAt: null }).where(eq(searches.id, search.id));
    await dispatchAlerts(db, quiet(), after(now, HOUR_MS + 1));
    expect(await told(owner.workspaceId)).toEqual([[waiting]]);
  });

  it('emails a find two workspaces have to both, each with its own score', async () => {
    const now = nextNow();
    const [first, second] = [await newOwner(), await newOwner()];
    const id = await found(await emailing(first, { frequency: 'immediate' }, now), now, { score: 91 });
    await dispatchAlerts(db, quiet(), now);
    await found(await emailing(second, { frequency: 'immediate' }, now), now, { score: 82, id });
    await dispatchAlerts(db, quiet(), now);
    for (const [owner, score] of [[first, 91], [second, 82]] as const) {
      expect(await told(owner.workspaceId)).toEqual([[id]]);
      await send((await notificationsOf(owner.workspaceId))[0]!.id, now);
      expect((await catcher.waitFor(owner.email)).text.match(/Score \d+/g)).toEqual([`Score ${score}`]);
    }
  });

  it('goes on past a search whose email cannot be queued, and fails naming how many could not', async () => {
    const now = nextNow();
    const [broken, fine] = [await newOwner(), await newOwner()];
    const bad = await emailing(broken, { frequency: '1d', hour: 1, timeZone: 'UTC' }, after(now, -2 * DAY_MS), { emailTimeZone: 'Mars/Olympus' });
    const good = await emailing(fine, { frequency: 'immediate' }, now);
    await found(good, now);
    const logs = captureLogs();
    await expect(dispatchAlerts(db, logs.logger, now)).rejects.toThrow('1 of 2 alerts could not be queued');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Alert could not be queued', channel: 'email', searchId: bad.id, err: expect.objectContaining({ message: expect.stringContaining('not a time zone') }) }));
    expect(await told(fine.workspaceId)).toHaveLength(1);
    await db.delete(searches).where(eq(searches.id, bad.id));
  });

  it('tells of a find by email, on the devices of its user and in Telegram, and on the others also when an email cannot be queued', async () => {
    const now = nextNow();
    // The push tests dispatch to every device that is signed in, so they must not see this one.
    await unseen(db, async tx => {
      const owner = await newOwnerIn(tx);
      const { session } = await createSession(tx, quiet(), owner.userId, 'signed_in', now);
      await saveDevice(tx, quiet(), session, null, newPushBrowser('https://fcm.googleapis.com').subscription, now);
      await tx.insert(telegramChats).values({ userId: owner.userId, chatId: 1, createdAt: now });
      const search = await emailing(owner, { frequency: 'immediate' }, now, { notifySince: now }, tx);
      const channelsOf = async (findId: string) => (await tx.select({ channel: notificationFinds.channel }).from(notificationFinds).where(eq(notificationFinds.findId, findId))).map(row => row.channel).sort();
      const first = await foundIn(tx, search, now);
      expect(await dispatchAlerts(tx, quiet(), now)).toEqual({ due: 1, emails: 1, pushes: 1, telegrams: 1, finds: 3, clients: 0, tasks: 0, listings: 0 });
      expect(await channelsOf(first)).toEqual(['email', 'push', 'telegram']);
      await tx.update(searches).set({ emailFrequency: '1d', emailHour: 1, emailTimeZone: 'Mars/Olympus' }).where(eq(searches.id, search.id));
      const second = await foundIn(tx, search, now);
      await expect(dispatchAlerts(tx, quiet(), after(now, HOUR_MS))).rejects.toThrow('1 of 3 alerts could not be queued');
      expect(await channelsOf(second)).toEqual(['push', 'telegram']);
    });
  });

  it('never records a find in two emails, whatever comes when and however many workers dispatch at once', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ search: fc.nat({ max: 1 }), finds: fc.nat({ max: 7 }), wait: fc.integer({ min: 1, max: 40 }) }), { minLength: 1, maxLength: 5 }), async steps => {
        let now = nextNow();
        const owner = await newOwner();
        const both = [await emailing(owner, { frequency: 'immediate' }, now), await emailing(owner, { frequency: '15m' }, now)];
        const all: string[] = [];
        for (const step of steps) {
          for (let count = 0; count < step.finds; count += 1) all.push(await found(both[step.search]!, now));
          now = after(now, step.wait * 60_000);
          await Promise.all([dispatchAlerts(db, quiet(), now), dispatchAlerts(db, quiet(), now)]);
        }
        await dispatchAlerts(db, quiet(), after(now, HOUR_MS));
        expect((await told(owner.workspaceId)).flat().sort()).toEqual(all.sort());
        await db.delete(searches).where(inArray(searches.id, both.map(search => search.id)));
      }),
      { numRuns: 25 }
    );
  }, 30_000);
});

describe('sendAlert', () => {
  /** A queued email of these finds of a new search, best first, all posted three hours before it is sent. */
  async function queued(titles: readonly string[] = ['Need a pool'], schedule: EmailSchedule = { frequency: '1h' }) {
    const start = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, schedule, start);
    for (const [at, title] of titles.entries()) await found(search, start, { title, score: 90 - at });
    const now = after(start, 3 * HOUR_MS);
    await dispatchAlerts(db, quiet(), now);
    const [notification] = await notificationsOf(owner.workspaceId);
    return { owner, search, now, id: notification!.id };
  }
  const one = async (owner: Owned) => (await notificationsOf(owner.workspaceId))[0];

  it('emails the finds to the owner’s confirmed address, best first, once', async () => {
    const { owner, search, now, id } = await queued(['Best', 'Second']);
    // Another member of the workspace gets none.
    const member = uniqueEmail('alerts-member');
    const { id: userId } = await createUser(db, quiet(), { email: member, passwordHash: null, verified: true }, new Date());
    await db.insert(memberships).values({ workspaceId: owner.workspaceId, userId, role: 'member' });
    const logs = captureLogs();
    await send(id, now, { logs });
    const mail = await catcher.waitFor(owner.email);
    expect(mail.subject).toBe('2 new finds: Pools');
    expect(mail.text.match(/^(Best|Second)$/gm)).toEqual(['Best', 'Second']);
    expect(mail.text).toContain('Score 90 · Request · example.com · posted 3 hours ago');
    expect(linkIn(mail, '/email-alerts').searchParams.get('token')).toBe(search.emailKey);
    expect(await one(owner)).toMatchObject({ attemptedAt: now, sentAt: now, failedAt: null });
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Email alert sent', notificationId: id, searchId: search.id, finds: 2 });
    expect(logs.raw()).not.toContain(owner.email);
    await send(id, after(now, 1));
    expect(mailsTo(owner.email)).toHaveLength(1);
    expect(mailsTo(member)).toEqual([]);
  });

  it('leaves out the links of locked finds in the email of a search, and says nothing else of stealth mode', async () => {
    const { owner, now, id } = await queued(['Best']);
    const communityId = await joinAt(db, owner.workspaceId);
    await db.update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.workspaceId, owner.workspaceId));
    await setStealth({ db, logger: quiet(), now }, owner.workspaceId, true);
    await send(id, now);
    const { text } = await catcher.waitFor(owner.email);
    expect(text).not.toContain('Stealth mode');
    expect(text).toContain('Locked: 0 of 9 ordinary interactions done in r/pools');
    expect(text).not.toContain('The post:');
  });

  it('tries again after the mail server refused it', async () => {
    const { owner, now, id } = await queued();
    const logs = captureLogs();
    await expect(send(id, now, { settings: NO_EMAILS, attempt: 3, logs })).rejects.toThrow(/ECONNREFUSED/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Email alert not sent: the mail server refused it', notificationId: id, attempt: 3 });
    expect(await one(owner)).toMatchObject({ attemptedAt: null, sentAt: null, failedAt: null });
    await send(id, now);
    expect(mailsTo(owner.email)).toHaveLength(1);
  });

  it('does not send again what a mail server took without saying so, and tells the searches page', async () => {
    const cutting = await startMailCatcher({ onceSent: 'cut' });
    try {
      const { owner, search, now, id } = await queued();
      const settings = { ...alerts, mailer: createMailer(cutting.url, 'alerts@clientsearch.example', quiet()) };
      const logs = captureLogs();
      await send(id, now, { settings, logs });
      expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Email alert given up: it may have arrived, so it is not sent again', notificationId: id });
      await send(id, now, { settings, attempt: 2 });
      expect(cutting.messages()).toHaveLength(1);
      expect(await one(owner)).toMatchObject({ attemptedAt: now, sentAt: null, failedAt: now });
      expect(await failedEmails(db, quiet(), owner.workspaceId, now)).toEqual(new Map([[search.id, now]]));
    } finally {
      await cutting.close();
    }
  });

  it('gives up on an email whose sending broke in a way it does not know, since it may have arrived, and logs why', async () => {
    const { owner, now, id } = await queued();
    const logs = captureLogs();
    await send(id, now, { settings: { ...alerts, mailer: { send: () => Promise.reject(new TypeError('broken')) } }, logs });
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Email alert given up: it may have arrived, so it is not sent again', notificationId: id, workspaceId: owner.workspaceId, err: { type: 'TypeError', message: 'broken' } });
    expect(await one(owner)).toMatchObject({ attemptedAt: now, sentAt: null, failedAt: now });
  });

  it('does not send again what a worker that stopped may have sent, and says so', async () => {
    const { owner, now, id } = await queued();
    await db.update(notifications).set({ attemptedAt: now }).where(eq(notifications.id, id));
    const logs = captureLogs();
    const later = after(now, HOUR_MS);
    await send(id, later, { attempt: 2, logs });
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Email alert given up: a worker stopped while sending it, so it may have arrived and is not sent again', notificationId: id }]);
    expect(await one(owner)).toMatchObject({ attemptedAt: now, sentAt: null, failedAt: later });
    expect(mailsTo(owner.email)).toEqual([]);
  });

  it('frees the finds of an email that was refused after it was given up, so the next email has them', async () => {
    const { owner, search, now, id } = await queued();
    const logs = captureLogs();
    const later = after(now, HOUR_MS);
    // The worker that took the job over gives the email up while the first one still waits for the mail server.
    const refused = async () => {
      await send(id, later, { attempt: 2 });
      expect(await one(owner)).toMatchObject({ failedAt: later });
      throw new MailNotSent('new finds', 'Try again later', undefined, 451, false);
    };
    await send(id, now, { settings: { ...alerts, mailer: { send: refused } }, logs });
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Email alert dropped: the mail server refused it after it was given up, so its finds can go in another', notificationId: id, workspaceId: owner.workspaceId, err: { responseCode: 451 } });
    expect(await one(owner)).toBeUndefined();
    await db.update(searches).set({ emailNextAt: later }).where(eq(searches.id, search.id));
    await dispatchAlerts(db, quiet(), later);
    const again = await one(owner);
    expect(again).toMatchObject({ attemptedAt: null, failedAt: null });
    await send(again!.id, later);
    expect(mailsTo(owner.email)).toHaveLength(1);
  });

  it.each([
    ['its search’s emails were paused', { emailPausedAt: new Date() }],
    ['its search was paused', { pausedAt: new Date() }],
    ['its search emails no more', { emailFrequency: null, emailNextAt: null, emailSince: null }]
  ])('drops an email once %s, so its finds can be emailed later', async (_why, change) => {
    const { owner, search, now, id } = await queued();
    await db.update(searches).set(change).where(eq(searches.id, search.id));
    const logs = captureLogs();
    await send(id, now, { logs });
    expect(logs.lines()).toMatchObject([{ level: 30, notificationId: id, msg: 'Email alert dropped: its search, client or watch is gone, paused or emails no more, or what it tells of was hidden, marked or closed or came before its emails were turned on' }]);
    expect(await told(owner.workspaceId)).toEqual([]);
    expect(mailsTo(owner.email)).toEqual([]);
  });

  it('drops an email whose search was deleted or whose finds were all hidden, and leaves out a hidden one', async () => {
    const hide = (findId: string) => db.update(workspaceFinds).set({ status: 'hidden', statusBeforeHidden: 'new' }).where(eq(workspaceFinds.findId, findId));
    const gone = await queued();
    await db.delete(searches).where(eq(searches.id, gone.search.id));
    await send(gone.id, gone.now);
    const hidden = await queued(['One', 'Two']);
    const [one] = await db.select({ id: finds.id }).from(finds).innerJoin(notificationFinds, eq(notificationFinds.findId, finds.id)).where(and(eq(notificationFinds.notificationId, hidden.id), eq(finds.title, 'One')));
    await hide(one!.id);
    const all = await queued();
    await hide((await toldIn(all.id))[0]!);
    await send(hidden.id, hidden.now);
    await send(all.id, all.now);
    expect((await catcher.waitFor(hidden.owner.email)).subject).toBe('New find: Two');
    for (const { owner } of [gone, all]) {
      expect(mailsTo(owner.email)).toEqual([]);
      expect(await told(owner.workspaceId)).toEqual([]);
    }
  });

  it('sends an email once when a second worker takes its job over before the first has begun to send it', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { owner, now, id } = await queued();
      const logs = captureLogs();
      await Promise.all([send(id, now, { logs }), send(id, now, { logs })]);
      await catcher.waitFor(owner.email);
      expect(mailsTo(owner.email)).toHaveLength(1);
      expect(logs.lines().filter(line => line.msg === 'Email alert sent')).toHaveLength(1);
      expect(await one(owner)).toMatchObject({ sentAt: now, failedAt: null });
    }
  });

  it('drops an email that waited to be sent while its search’s emails were paused and resumed, as only later finds are emailed', async () => {
    const { owner, search, now, id } = await queued();
    for (const pause of [true, false]) await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause, now: after(now, 1) });
    await send(id, after(now, 2));
    const later = await found(search, after(now, 3));
    await dispatchAlerts(db, quiet(), after(now, HOUR_MS));
    expect(await told(owner.workspaceId)).toEqual([[later]]);
    expect(mailsTo(owner.email)).toEqual([]);
  });

  it('does nothing for an email whose record is gone, and fails when its owner has no confirmed address', async () => {
    const logs = captureLogs();
    await send(randomUUID(), new Date(), { logs });
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Email alert not sent: its workspace was deleted or its finds expired' }]);
    const { owner, now, id } = await queued();
    await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.email, owner.email));
    await expect(send(id, now)).rejects.toThrow(`Workspace ${owner.workspaceId} has no owner with a confirmed address, so notification ${id} cannot be sent`);
    expect(await one(owner)).toMatchObject({ attemptedAt: null, failedAt: null });
    expect(mailsTo(owner.email)).toEqual([]);
  });
});

describe('emails whose job failed', () => {
  /** An immediate search's finds, each queued in its own email, and the jobs that send them. */
  async function threeQueued() {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, { frequency: 'immediate' }, now);
    for (let count = 0; count < 3; count += 1) await found(search, now);
    await dispatchAlerts(db, quiet(), now);
    const [failing, stopping, fine] = await notificationsOf(owner.workspaceId);
    return { now, owner, search, failing: failing!, stopping: stopping!, fine: fine! };
  }
  const jobFor = (id: string) => eq(jobs.dedupeKey, `${EMAIL_JOB}:${id}`);

  it('are recorded as failed by the next dispatch, whatever failed them, and show on the searches page for a week whatever came after', async () => {
    const { now, owner, search, failing, stopping, fine } = await threeQueued();
    const locked = { status: 'running' as const, attempts: SEND_ATTEMPTS, lockedBy: 'alerts-test', lockedUntil: now };
    const [held] = await db.update(jobs).set(locked).where(jobFor(failing.id)).returning();
    await db.update(jobs).set(locked).where(jobFor(stopping.id));
    await failJob(db, quiet(), { ...jobOf(SEND_ATTEMPTS), id: held!.id }, new Error('no owner'), now);
    await send(fine.id, now);
    await dispatchAlerts(db, quiet(), now);
    const states = async () => Object.fromEntries((await notificationsOf(owner.workspaceId)).map(each => [each.id, each.failedAt]));
    expect(await states()).toEqual({ [failing.id]: now, [stopping.id]: null, [fine.id]: null });

    const later = after(now, 60_000);
    await failAbandonedJobs(db, quiet(), later);
    const logs = captureLogs();
    await dispatchAlerts(db, logs.logger, later);
    expect(logs.lines().filter(line => line.level === 50)).toEqual([expect.objectContaining({ msg: 'Email alert failed: its job ran out of tries', notificationId: stopping.id, workspaceId: owner.workspaceId })]);
    expect(await states()).toEqual({ [failing.id]: now, [stopping.id]: later, [fine.id]: null });

    const shown = (at: Date, workspaceId = owner.workspaceId) => failedEmails(db, quiet(), workspaceId, at);
    expect(await shown(later)).toEqual(new Map([[search.id, later]]));
    expect(await shown(after(later, 7 * DAY_MS))).toEqual(new Map([[search.id, later]]));
    expect(await shown(after(later, 7 * DAY_MS + 1))).toEqual(new Map());
    expect(await shown(later, (await newOwner()).workspaceId)).toEqual(new Map());
    // An alert that failed on another channel is no failed email.
    await db.update(notifications).set({ channel: 'telegram' }).where(eq(notifications.id, stopping.id));
    expect(await shown(later)).toEqual(new Map([[search.id, now]]));
  });
});

describe('the worker’s jobs', () => {
  it('dispatches every minute, and sends what that queued', async () => {
    expect(builtInSchedules).toContainEqual({ key: ALERTS_JOB, kind: ALERTS_JOB, payload: {}, everySeconds: 60 });
    const now = nextNow();
    const owner = await newOwner();
    await found(await emailing(owner, { frequency: 'immediate' }, now), now);
    const runner = { keys: { mode: 'hosted' as const, appKeys: {}, sealKey: Buffer.alloc(32) }, endpoints: {} as never, sources: {} as never, claude: '', camera: '' };
    const handlers = jobHandlers(db, runner, { ...NO_EMAILS, ...alerts }, null);
    const context = { job: jobOf(1), logger: quiet(), now, signal: new AbortController().signal };
    await handlers[ALERTS_JOB]!({}, context);
    const [notification] = await notificationsOf(owner.workspaceId);
    await handlers[EMAIL_JOB]!({ notificationId: notification!.id }, context);
    expect((await catcher.waitFor(owner.email)).subject).toBe('New find: Need a pool');
  });
});

describe('pausing and turning off', () => {
  const DAILY: EmailSchedule = { frequency: '7d', hour: 8, weekday: 1, timeZone: 'America/Sao_Paulo' };
  const stored = async (id: string) => (await db.select().from(searches).where(eq(searches.id, id)))[0]!;

  it('pauses a search’s emails and resumes them for finds from then on, keeping when they come', async () => {
    const start = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, DAILY, start);
    const [paused, resumed] = [after(start, HOUR_MS), after(start, 20 * DAY_MS)];
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause: true, now: paused })).toBe(true);
    // Pausing again keeps since when.
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause: true, now: resumed })).toBe(true);
    expect(await stored(search.id)).toMatchObject({ emailPausedAt: paused, emailSince: start });
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause: false, now: resumed })).toBe(true);
    const running = await stored(search.id);
    expect(running).toMatchObject({ ...emailFields(DAILY, resumed), emailPausedAt: null });
    expect(emailScheduleOf(running)).toEqual(DAILY);
    // Resuming what runs drops none of the finds that wait.
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause: false, now: after(resumed, 1) })).toBe(true);
    expect(await stored(search.id)).toEqual(running);
  });

  it('refuses another workspace’s search, one that is not there and one that emails nothing', async () => {
    const now = nextNow();
    const [owner, other] = [await newOwner(), await newOwner()];
    const search = await emailing(owner, DAILY, now);
    const logs = captureLogs();
    expect(await pauseEmails(db, logs.logger, { workspaceId: other.workspaceId, id: search.id }, { pause: true, now })).toBe(false);
    expect(logs.lines()).toMatchObject([{ level: 20, workspaceId: other.workspaceId, searchId: search.id, pause: true, found: false }]);
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: randomUUID() }, { pause: true, now })).toBe(false);
    expect(await stored(search.id)).toEqual(search);
    expect(await stopEmails(db, quiet(), owner.workspaceId)).toBe(1);
    expect(await pauseEmails(db, quiet(), { workspaceId: owner.workspaceId, id: search.id }, { pause: true, now })).toBe(false);
    expect((await stored(search.id)).emailPausedAt).toBeNull();
  });

  it('turns off every email of one workspace, paused or not, and of no other', async () => {
    const now = nextNow();
    const [owner, other] = [await newOwner(), await newOwner()];
    const mine = [await emailing(owner, DAILY, now, { emailPausedAt: now }), await emailing(owner, { frequency: 'immediate' }, now)];
    const theirs = await emailing(other, DAILY, now);
    expect(await stopEmails(db, quiet(), owner.workspaceId)).toBe(2);
    for (const { id } of mine) expect(await stored(id)).toMatchObject({ emailFrequency: null, emailHour: null, emailWeekday: null, emailTimeZone: null, emailNextAt: null, emailSince: null, emailPausedAt: null });
    expect(await stored(theirs.id)).toEqual(theirs);
    expect(await stopEmails(db, quiet(), owner.workspaceId)).toBe(0);
  });

  it('finds a search by the key of its links, and nothing by another', async () => {
    const now = nextNow();
    const owner = await newOwner();
    const search = await emailing(owner, DAILY, now, { emailPausedAt: now });
    const looked = { id: search.id, workspaceId: owner.workspaceId, name: 'Pools', kind: 'search' };
    expect(await senderOfEmailKey(db, quiet(), search.emailKey!)).toEqual({ ...looked, on: true, anyOn: true, pausedAt: now });
    await stopEmails(db, quiet(), owner.workspaceId);
    expect(await senderOfEmailKey(db, quiet(), search.emailKey!)).toEqual({ ...looked, on: false, anyOn: false, pausedAt: null });
    expect(await senderOfEmailKey(db, quiet(), randomUUID())).toBeNull();
  });
});
