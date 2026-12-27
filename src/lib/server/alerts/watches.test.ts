import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSession } from '../auth/sessions.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { jobs, mapSearches, mapSightings, mapWatches, notificationBusinesses, notifications, telegramChats, workspaceBusinesses } from '../db/schema.js';
import { createMailer } from '../mail/mailer.js';
import { EMAILED_FINDS } from '../mail/finds.js';
import { sweepRetention } from '../retention.js';
import { newOwner, TEST_PUSH, type Owned } from '../testing/alerts.js';
import { ORIGIN } from '../testing/auth.js';
import { newLead, newLook, newMapSearch, newWatch } from '../testing/businesses.js';
import { appConnection } from '../testing/database.js';
import { unseen } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { newPushBrowser } from '../testing/push-browser.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsTelegram, TEST_BOT_TOKEN, type TestBot } from '../testing/telegram.js';
import { saveDevice } from './devices.js';
import { dispatchAlerts, dispatchListings } from './dispatch.js';
import { EMAIL_JOB, failedEmails, sendAlert } from './email.js';
import { listingsPush, listingsText, type ToldListing } from './listings.js';
import { PUSH_JOB, sendPush } from './push.js';
import { senderOfEmailKey, stopEmails, stopWatchEmails } from './settings.js';
import { sendTelegram, TELEGRAM_JOB } from './telegram.js';
import { queueListings } from './watches.js';

const { db, pool } = appConnection();
let catcher: MailCatcher;
let service: SearchStandIn;
let telegram: TestBot;
beforeAll(async () => {
  catcher = await startMailCatcher();
  service = await startSearchStandIn();
  telegram = answerAsTelegram(service);
});
afterAll(async () => {
  await catcher.close();
  await service.close();
  await pool.end();
});

const NOW = new Date('2026-12-22T12:00:00.000Z');
const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const quiet = () => captureLogs().logger;

const NO_LOOK = { lookId: null, progressedAt: null };
/** An owner who watches a map search, and is told of its new listings by email, on their devices and in Telegram unless the watch says otherwise. */
async function watching(tx: Queryable, watch: Partial<typeof mapWatches.$inferInsert> = {}) {
  const owner = await newOwner(tx);
  const { searchId, emailKey } = await newWatch(tx, await newMapSearch(tx, owner.workspaceId), { emailSince: NOW, notifySince: NOW, ...NO_LOOK, ...watch });
  return { ...owner, searchId, emailKey: emailKey! };
}
type Watching = Awaited<ReturnType<typeof watching>>;
/** Gives a workspace a business that a look of its watch saw first at a time. */
async function newOnMap(tx: Queryable, { workspaceId, searchId }: Pick<Watching, 'workspaceId' | 'searchId'>, listedAt: Date | null, { lead, ...fields }: Parameters<typeof newLead>[2] & { lead?: Parameters<typeof newLead>[3] } = {}) {
  const { id, sourceId } = await newLead(tx, workspaceId, { sourceId: randomUUID(), ...fields }, { listedAt, ...lead });
  await tx.insert(mapSightings).values({ searchId, sourceId });
  return id;
}
const connect = (tx: Queryable, { userId }: Owned, at: Date, chatId = 42) => tx.insert(telegramChats).values({ userId, chatId, createdAt: at });
async function device(tx: Queryable, { userId }: Owned, at: Date) {
  const { session } = await createSession(tx, quiet(), userId, 'signed_in', at);
  const browser = newPushBrowser(service.origin);
  service.answer(browser.path, { status: 201 });
  await saveDevice(tx, quiet(), session, null, browser.subscription, at);
  return { read: () => service.received().filter(({ path }) => path === browser.path).map(browser.read) };
}
/** The messages recorded for a workspace, by channel, with the businesses in each. */
async function recorded(tx: Queryable, { workspaceId }: Owned) {
  const rows = await tx.select({ channel: notifications.channel, id: notifications.id, businessId: notificationBusinesses.businessId }).from(notifications).innerJoin(notificationBusinesses, eq(notificationBusinesses.notificationId, notifications.id)).where(eq(notifications.workspaceId, workspaceId));
  return (channel: 'email' | 'push' | 'telegram') => [...Map.groupBy(rows.filter(row => row.channel === channel), ({ id }) => id).values()].map(message => message.map(({ businessId }) => businessId).toSorted());
}
const messageOf = async ({ workspaceId }: Owned, channel: 'email' | 'push' | 'telegram') => single(await db.select().from(notifications).where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.channel, channel))));
/** The jobs queued for one message, as the worker claims them. */
const jobsOf = async (tx: Queryable, kind: string, notificationId: string) => (await tx.select().from(jobs).where(eq(jobs.kind, kind))).filter(({ payload }) => (payload as { notificationId: string }).notificationId === notificationId);

const settings = () => ({ mailer: createMailer(catcher.url, 'ClientSearch <alerts@clientsearch.example>', quiet()), origin: ORIGIN });
const contextAt = (now: Date, logger = quiet()) => ({ job: { id: randomUUID(), kind: 'test', attempt: 1 } as never, logger, now, signal: new AbortController().signal });
/** Sends every message queued for an owner, as the worker does. */
async function sendAll(owner: Owned, now: Date, logger = quiet()) {
  const about = { [EMAIL_JOB]: 'email', [PUSH_JOB]: 'push', [TELEGRAM_JOB]: 'telegram' } as const;
  for (const { id, channel } of await db.select().from(notifications).where(eq(notifications.workspaceId, owner.workspaceId))) {
    for (const { kind, payload } of (await Promise.all(Object.keys(about).map(each => jobsOf(db, each, id)))).flat()) {
      expect(about[kind as keyof typeof about]).toBe(channel);
      if (kind === EMAIL_JOB) await sendAlert(db, settings(), payload, contextAt(now, logger));
      if (kind === PUSH_JOB) await sendPush(db, TEST_PUSH, payload, contextAt(now, logger));
      if (kind === TELEGRAM_JOB) await sendTelegram(db, { endpoint: service.origin, keys: { mode: 'hosted', appKeys: { telegram: { botToken: TEST_BOT_TOKEN } }, sealKey: Buffer.alloc(32, 6) } }, ORIGIN, payload, contextAt(now, logger));
    }
  }
}

/** A connection that loses what is recorded for a workspace, as when the database fails at the end, and no other's. */
const failingFor = (tx: Queryable, owner: Owned): Queryable => {
  const transaction = (work: Parameters<typeof tx.transaction>[0]) =>
    tx.transaction(async inner => {
      const result = await work(inner);
      if ((await recorded(inner, owner))('email').length > 0) throw new Error('no database');
      return result;
    });
  return Object.assign(Object.create(tx) as Queryable, { transaction });
};

// Dispatching reaches every watch, so each test of it runs in a transaction that is undone.
describe('dispatchListings', () => {
  it('queues one message on each channel of what is new since the channel was turned on, once', () =>
    unseen(db, async tx => {
      const owner = await watching(tx);
      await device(tx, owner, after(10));
      await device(tx, owner, after(12));
      await connect(tx, owner, after(20));
      const at = [await newOnMap(tx, owner, after(0)), await newOnMap(tx, owner, after(10)), await newOnMap(tx, owner, after(20))];
      await newOnMap(tx, owner, after(-1));
      await newOnMap(tx, owner, null);
      await newOnMap(tx, owner, after(30), { closed: true });
      await newOnMap(tx, owner, after(30), { lead: { status: 'hidden' } });
      await newLead(tx, owner.workspaceId, {}, { listedAt: after(30) });
      const logs = captureLogs();
      expect(await dispatchListings(tx, logs.logger, after(40))).toMatchObject({ messages: 3, finds: 6, failures: [] });
      const told = await recorded(tx, owner);
      expect([told('email'), told('push'), told('telegram')]).toEqual([[at.toSorted()], [at.slice(1).toSorted()], [[at[2]]]]);
      const messages = await tx.select().from(notifications).where(eq(notifications.workspaceId, owner.workspaceId));
      expect(messages.map(({ watchId, searchId, clientId, createdAt }) => ({ watchId, searchId, clientId, createdAt }))).toEqual(Array(3).fill({ watchId: owner.searchId, searchId: null, clientId: null, createdAt: after(40) }));
      const queued = Object.fromEntries(await Promise.all(messages.map(async ({ channel, id }) => [channel, (await Promise.all([EMAIL_JOB, PUSH_JOB, TELEGRAM_JOB].map(kind => jobsOf(tx, kind, id)))).flat().length] as const)));
      expect(queued).toEqual({ email: 1, push: 2, telegram: 1 });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Email alert queued', watchId: owner.searchId, finds: 3 }));
      expect(await dispatchListings(tx, quiet(), after(41))).toMatchObject({ messages: 0, finds: 0 });
    }));

  it('waits for a look to end, so that one look makes one message', () =>
    unseen(db, async tx => {
      const owner = await watching(tx, { lookId: randomUUID(), progressedAt: NOW });
      const listed = await newOnMap(tx, owner, after(1));
      await dispatchListings(tx, quiet(), after(2));
      expect((await recorded(tx, owner))('email')).toEqual([]);
      await tx.update(mapWatches).set({ lookId: null, progressedAt: null }).where(eq(mapWatches.searchId, owner.searchId));
      await dispatchListings(tx, quiet(), after(3));
      expect((await recorded(tx, owner))('email')).toEqual([[listed]]);
    }));

  it('tells only on the channels that are on and reach someone', () =>
    unseen(db, async tx => {
      const [silent, emailOnly, notifyOnly, unreachable] = [await watching(tx, { emailSince: null, notifySince: null }), await watching(tx, { notifySince: null }), await watching(tx, { emailSince: null }), await watching(tx, { emailSince: null })];
      for (const owner of [silent, emailOnly, notifyOnly]) {
        await device(tx, owner, NOW);
        await connect(tx, owner, NOW);
      }
      for (const owner of [silent, emailOnly, notifyOnly, unreachable]) await newOnMap(tx, owner, after(1));
      await dispatchListings(tx, quiet(), after(2));
      const counts = async (owner: Owned) => {
        const told = await recorded(tx, owner);
        return [told('email').length, told('push').length, told('telegram').length];
      };
      expect([await counts(silent), await counts(emailOnly), await counts(notifyOnly), await counts(unreachable)]).toEqual([[0, 0, 0], [1, 0, 0], [0, 1, 1], [0, 0, 0]]);
    }));

  it('tells of a business that two watches saw once, and of none of another workspace', () =>
    unseen(db, async tx => {
      const owner = await watching(tx);
      const { id: second } = await newMapSearch(tx, owner.workspaceId, { kind: 'roofers' });
      await tx.insert(mapWatches).values({ searchId: second, workspaceId: owner.workspaceId, most: 5, emailSince: NOW });
      const other = await watching(tx);
      const listed = await newLead(tx, owner.workspaceId, {}, { listedAt: after(1) });
      for (const searchId of [owner.searchId, second, other.searchId]) await tx.insert(mapSightings).values({ searchId, sourceId: listed.sourceId });
      await dispatchListings(tx, quiet(), after(2));
      expect((await recorded(tx, owner))('email')).toEqual([[listed.id]]);
      expect((await recorded(tx, other))('email')).toEqual([]);
    }));

  it('goes on with the other watches when one fails, and says which', async () => {
    await unseen(db, async tx => {
      const [broken, fine] = [await watching(tx), await watching(tx)];
      await newOnMap(tx, broken, after(1));
      const listed = await newOnMap(tx, fine, after(1));
      const logs = captureLogs();
      expect((await dispatchListings(failingFor(tx, broken), logs.logger, after(2))).failures).toEqual([new Error('no database')]);
      expect([(await recorded(tx, broken))('email'), (await recorded(tx, fine))('email')]).toEqual([[], [[listed]]]);
      expect(logs.lines().filter(({ level }) => level === 50)).toEqual([expect.objectContaining({ msg: 'Alert could not be queued', channel: 'listings', watchId: broken.searchId })]);
    });
  });

  it('is part of dispatching every alert, which fails when a watch does', () =>
    unseen(db, async tx => {
      const owner = await watching(tx);
      await newOnMap(tx, owner, after(1));
      await expect(dispatchAlerts(failingFor(tx, owner), quiet(), after(2))).rejects.toThrow(/^1 of \d+ alerts could not be queued/);
      expect(await dispatchAlerts(tx, quiet(), after(2))).toMatchObject({ listings: 1 });
    }));

  it('leaves a watch alone whose look began meanwhile, and says why a channel reaches nobody', () =>
    unseen(db, async tx => {
      const owner = await watching(tx, { emailSince: null });
      await newOnMap(tx, owner, after(1));
      const logs = captureLogs();
      expect(await queueListings(tx, logs.logger, owner.searchId, after(2))).toEqual({ messages: 0, finds: 0 });
      for (const msg of ['Notification not queued: no device of its owner takes any', 'Telegram alert not queued: its owner’s chat takes none']) expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg, watchId: owner.searchId }));
      await connect(tx, owner, NOW);
      await tx.update(mapWatches).set(newLook()).where(eq(mapWatches.searchId, owner.searchId));
      expect(await queueListings(tx, quiet(), owner.searchId, after(2))).toEqual({ messages: 0, finds: 0 });
    }));

  it('never tells of a business twice, and tells of each that came while the watch emailed', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ listings: fc.nat({ max: 3 }), on: fc.boolean() }), { minLength: 1, maxLength: 5 }), steps =>
        unseen(db, async tx => {
          const owner = await watching(tx, { notifySince: null });
          const expected: string[] = [];
          let since: Date | null = NOW;
          for (const [at, { listings, on }] of steps.entries()) {
            const now = after(at + 1);
            since = on ? (since ?? now) : null;
            await tx.update(mapWatches).set({ emailSince: since }).where(eq(mapWatches.searchId, owner.searchId));
            for (let each = 0; each < listings; each += 1) {
              const id = await newOnMap(tx, owner, now);
              if (on) expected.push(id);
            }
            await queueListings(tx, quiet(), owner.searchId, now);
          }
          expect((await recorded(tx, owner))('email').flat().toSorted()).toEqual(expected.toSorted());
        })
      ),
      { numRuns: 15 }
    );
  });
});

/** An owner as `watching` makes them whose watch has a look going on, so what other tests dispatch meanwhile leaves it alone. */
const watchingAside = (watch: Partial<typeof mapWatches.$inferInsert> = {}) => watching(db, { ...newLook(), ...watch });
/** Queues what such a watch tells of, as once its look ended. */
const queueAside = ({ searchId }: Watching, now: Date) =>
  db.transaction(async tx => {
    const look = (set: ReturnType<typeof newLook> | typeof NO_LOOK) => tx.update(mapWatches).set(set).where(eq(mapWatches.searchId, searchId));
    await look(NO_LOOK);
    const queued = await queueListings(tx, quiet(), searchId, now);
    await look(newLook());
    return queued;
  });

describe('the messages of new listings', () => {
  it('reach the owner by email, on a device and in Telegram, with where to find each business', async () => {
    const owner = await watchingAside();
    const phone = await device(db, owner, NOW);
    await connect(db, owner, NOW, 4_201);
    await newOnMap(db, owner, after(2), { name: 'Soon <b>Plumbing</b>', category: 'Plumber', address: '1 Main St', phone: '+1 512-555-0100', opening: true });
    await queueAside(owner, after(3));
    const logs = captureLogs();
    await sendAll(owner, after(4), logs.logger);
    const mail = await catcher.waitFor(owner.email);
    expect(mail.subject).toBe('New listing: Soon <b>Plumbing</b>');
    expect(mail.text).toContain('Your map search “plumbers in Austin, TX” has a new listing on Google Maps.');
    for (const part of ['Plumber · not open yet', '1 Main St', '+1 512-555-0100', 'No website on Google Maps', `${ORIGIN}/app/map/new`]) expect(mail.text).toContain(part);
    expect(mail.html).toContain('Soon &lt;b&gt;Plumbing&lt;/b&gt;');
    expect(new URL(mail.unsubscribe!).searchParams.get('token')).toBe(owner.emailKey);
    expect(phone.read()).toEqual([{ title: 'Soon <b>Plumbing</b>', body: 'New listing · Plumber · not open yet · plumbers in Austin, TX', path: '/app/map/new', tag: (await messageOf(owner, 'push')).id }]);
    expect(telegram.sent().filter(({ chat_id: chat }) => chat === 4_201).map(({ text }) => text)).toEqual([expect.stringContaining('1 Main St')]);
    for (const channel of ['email', 'push', 'telegram'] as const) expect(await messageOf(owner, channel)).toMatchObject({ sentAt: after(4), failedAt: null });
    for (const msg of ['Email alert sent', 'Notification sent', 'Telegram alert sent']) expect(logs.lines()).toContainEqual(expect.objectContaining({ msg, watchId: owner.searchId, finds: 1 }));
    for (const channel of ['email', 'push', 'telegram'] as const) expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'New listings of a message read', notificationId: (await messageOf(owner, channel)).id, channel, listings: 1 }));
    await sendAll(owner, after(5));
    expect(catcher.messages().filter(({ to }) => to.includes(owner.email))).toHaveLength(1);
  });

  it.each([
    ['the watch is stopped', (owner: Watching) => db.delete(mapWatches).where(eq(mapWatches.searchId, owner.searchId))],
    ['its search is deleted', (owner: Watching) => db.delete(mapSearches).where(eq(mapSearches.id, owner.searchId))],
    ['its alerts are turned off', (owner: Watching) => db.update(mapWatches).set({ emailSince: null, notifySince: null }).where(eq(mapWatches.searchId, owner.searchId))],
    ['its alerts are turned off and on again', (owner: Watching) => db.update(mapWatches).set({ emailSince: after(4), notifySince: after(4) }).where(eq(mapWatches.searchId, owner.searchId))],
    ['its user marked the business', (owner: Watching) => db.update(workspaceBusinesses).set({ status: 'contacted' }).where(eq(workspaceBusinesses.workspaceId, owner.workspaceId))]
  ])('are dropped when %s before they go out', async (_what, change) => {
    const owner = await watchingAside();
    const phone = await device(db, owner, NOW);
    await connect(db, owner, NOW, 4_202);
    await newOnMap(db, owner, after(2));
    await queueAside(owner, after(3));
    await change(owner);
    const before = telegram.sent().length;
    await sendAll(owner, after(5));
    expect(phone.read()).toEqual([]);
    expect(telegram.sent()).toHaveLength(before);
    expect(catcher.messages().filter(({ to }) => to.includes(owner.email))).toEqual([]);
    expect(await db.select().from(notifications).where(eq(notifications.workspaceId, owner.workspaceId))).toEqual([]);
  });

  it('that were dropped leave their business to another watch that saw it', async () => {
    const owner = await watchingAside({ emailSince: null });
    const second = await newWatch(db, await newMapSearch(db, owner.workspaceId, { kind: 'roofers' }), { notifySince: NOW });
    const phone = await device(db, owner, NOW);
    const { sourceId } = await newLead(db, owner.workspaceId, { name: 'Seen twice' }, { listedAt: after(2) });
    for (const { searchId } of [owner, second]) await db.insert(mapSightings).values({ searchId, sourceId });
    await queueAside(owner, after(3));
    await db.update(mapWatches).set({ notifySince: null }).where(eq(mapWatches.searchId, owner.searchId));
    await sendAll(owner, after(4));
    expect(phone.read()).toEqual([]);
    await queueAside({ ...owner, searchId: second.searchId }, after(5));
    await sendAll(owner, after(6));
    expect(phone.read()).toMatchObject([{ title: 'Seen twice' }]);
  });

  it('tell each workspace on its own of a business that both have on their lists', async () => {
    const [mine, theirs] = [await watchingAside({ notifySince: null }), await watchingAside({ notifySince: null })];
    const shared = await newLead(db, mine.workspaceId, { name: `Shared ${randomUUID()}` }, { listedAt: after(1) });
    await db.insert(workspaceBusinesses).values({ workspaceId: theirs.workspaceId, businessId: shared.id, listedAt: after(1) });
    for (const { searchId } of [mine, theirs]) await db.insert(mapSightings).values({ searchId, sourceId: shared.sourceId });
    for (const owner of [mine, theirs]) expect(await queueAside(owner, after(2))).toEqual({ messages: 1, finds: 1 });
    await db.update(workspaceBusinesses).set({ status: 'contacted' }).where(eq(workspaceBusinesses.workspaceId, mine.workspaceId));
    for (const owner of [mine, theirs]) await sendAll(owner, after(3));
    expect((await catcher.waitFor(theirs.email)).subject).toBe(`New listing: ${shared.name}`);
    expect(catcher.messages().filter(({ to }) => to.includes(mine.email))).toEqual([]);
  });

  it('show all that Google Maps says of a business in the email, each on one line and as text', async () => {
    const owner = await watchingAside({ notifySince: null });
    await newOnMap(db, owner, after(1), { name: 'Joe’s', category: 'Plumber\n<i>', address: '1 <b>Main</b> St\r\nAustin', phone: '+1\n512', website: 'https://joe.example/?a=1&b=2', websiteKind: 'own', sourceId: 'place-joe' });
    await queueAside(owner, after(2));
    await sendAll(owner, after(3));
    const mail = await catcher.waitFor(owner.email);
    expect(mail.text).toContain('Joe’s\nPlumber <i>\n1 <b>Main</b> St Austin\n+1 512\nWebsite: https://joe.example/?a=1&b=2\nOn Google Maps: https://www.google.com/maps/');
    expect(mail.html).toContain('Plumber &lt;i&gt;<br>1 &lt;b&gt;Main&lt;/b&gt; St Austin<br>+1 512<br><a href="https://joe.example/?a=1&amp;b=2">Open the website</a>');
    expect(mail.html).toMatch(/<a href="https:\/\/www\.google\.com\/maps\/[^"]*query_place_id=place-joe[^"]*">Joe’s<\/a>/);
  });

  it('list the newest first, and count the rest', async () => {
    const owner = await watchingAside({ notifySince: null });
    for (let each = 1; each <= EMAILED_FINDS + 2; each += 1) await newOnMap(db, owner, after(each), { name: `Business ${each}.` });
    await queueAside(owner, after(60));
    await sendAll(owner, after(61));
    const { subject, text } = await catcher.waitFor(owner.email);
    expect(subject).toBe('27 new listings: plumbers in Austin, TX');
    expect(text).toContain('has 27 new listings on Google Maps, the newest first.');
    expect(text.match(/Business \d+\./g)).toEqual(Array.from({ length: EMAILED_FINDS }, (_, each) => `Business ${EMAILED_FINDS + 2 - each}.`));
    expect(text).toContain('See the other 2 in ClientSearch');
  });

  it('that failed are shown for the watch', async () => {
    const owner = await watchingAside();
    await newOnMap(db, owner, after(1));
    await queueAside(owner, after(2));
    const { id } = await messageOf(owner, 'email');
    const cutting = await startMailCatcher({ onceSent: 'cut' });
    try {
      await sendAlert(db, { ...settings(), mailer: createMailer(cutting.url, 'alerts@clientsearch.example', quiet()) }, { notificationId: id }, contextAt(after(3)));
    } finally {
      await cutting.close();
    }
    expect(await failedEmails(db, quiet(), owner.workspaceId, after(4))).toEqual(new Map([[owner.searchId, after(3)]]));
  });

  it('keep their record until the last business in them is gone', async () => {
    const at = new Date('1990-05-05T00:00:00.000Z');
    const owner = await watchingAside({ emailSince: at, notifySince: null });
    const businessId = await newOnMap(db, owner, at, { fetchedAt: new Date() });
    await queueAside(owner, at);
    const left = () => db.$count(notifications, eq(notifications.workspaceId, owner.workspaceId));
    await sweepRetention(db, quiet(), new Date('1990-05-06T00:00:00.000Z'));
    expect(await left()).toBe(1);
    await db.delete(workspaceBusinesses).where(eq(workspaceBusinesses.businessId, businessId));
    await sweepRetention(db, quiet(), new Date('1990-05-06T00:00:00.000Z'));
    expect(await left()).toBe(0);
  });
});

describe('the texts for a phone', () => {
  const watch = { id: randomUUID(), name: 'plumbers in Austin, TX' };
  const listing = (fields: Partial<ToldListing> = {}): ToldListing => ({ id: randomUUID(), name: 'Joe’s', category: null, address: null, phone: null, website: null, opening: null, mapUrl: 'https://www.google.com/maps/', ...fields });

  it('keep each thing known of a business on one line', () => {
    const odd = listing({ name: 'Joe’s\nPlumbing', address: '1 A St\r\nAustin' });
    expect(listingsText(ORIGIN, watch, [odd])).toContain('Joe’s Plumbing\n');
    expect(listingsText(ORIGIN, watch, [odd])).toContain('1 A St Austin');
    expect(listingsPush('t', watch, [odd]).title).toBe('Joe’s Plumbing');
  });

  it('name the first businesses of several', () => {
    const told = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(name => listing({ name: `${name} Plumbing` }));
    expect(listingsPush('tag', watch, told)).toEqual({ title: '7 new listings: plumbers in Austin, TX', body: 'A Plumbing, B Plumbing, C Plumbing and 4 more', path: '/app/map/new', tag: 'tag' });
    expect(listingsPush('tag', watch, told.slice(0, 2)).body).toBe('A Plumbing, B Plumbing');
    const text = listingsText(ORIGIN, watch, told);
    expect(text).toMatch(/^7 new listings: plumbers in Austin, TX/);
    expect(text).toContain('E Plumbing');
    expect(text).not.toContain('F Plumbing');
    expect(text).toContain(`The other 2: ${ORIGIN}/app/map/new`);
    expect(listingsText(ORIGIN, watch, told.slice(0, 5))).toContain(`All your new listings: ${ORIGIN}/app/map/new`);
  });

  it('fit what Telegram and a push service take, whatever Google Maps says of the businesses', async () => {
    const long = fc.string({ unit: 'grapheme', maxLength: 2_000, size: 'max' });
    await fc.assert(
      fc.property(fc.array(fc.record({ name: long, category: long, address: long, phone: long, website: long }), { minLength: 1, maxLength: 12 }), long, (fields, name) => {
        const told = fields.map(each => listing({ ...each, opening: true }));
        expect(listingsText(ORIGIN, { ...watch, name }, told).length).toBeLessThanOrEqual(4_096);
        expect(Buffer.byteLength(JSON.stringify(listingsPush('tag', { ...watch, name }, told)))).toBeLessThanOrEqual(3_900);
      }),
      { numRuns: 60 }
    );
  });
});

describe('turning the emails of a watch off', () => {
  it('finds the watch by the key in its links, and stops its emails alone or all of the workspace’s', async () => {
    const owner = await watchingAside();
    await newWatch(db, await newMapSearch(db, owner.workspaceId, { kind: 'roofers' }), { emailSince: NOW, notifySince: NOW });
    const stands = { id: owner.searchId, workspaceId: owner.workspaceId, name: 'plumbers in Austin, TX', kind: 'watch', pausedAt: null };
    expect(await senderOfEmailKey(db, quiet(), owner.emailKey)).toEqual({ ...stands, on: true, anyOn: true });
    const other = await watchingAside();
    expect(await stopWatchEmails(db, quiet(), { workspaceId: other.workspaceId, id: owner.searchId })).toBe(false);
    expect(await stopWatchEmails(db, quiet(), { workspaceId: owner.workspaceId, id: owner.searchId })).toBe(true);
    expect(await stopWatchEmails(db, quiet(), { workspaceId: owner.workspaceId, id: owner.searchId })).toBe(false);
    expect(await senderOfEmailKey(db, quiet(), owner.emailKey)).toEqual({ ...stands, on: false, anyOn: true });
    expect(await stopEmails(db, quiet(), owner.workspaceId)).toBe(1);
    expect(await senderOfEmailKey(db, quiet(), owner.emailKey)).toEqual({ ...stands, on: false, anyOn: false });
    expect(await db.select({ notifySince: mapWatches.notifySince }).from(mapWatches).where(eq(mapWatches.workspaceId, owner.workspaceId))).toEqual([{ notifySince: NOW }, { notifySince: NOW }]);
    expect(await senderOfEmailKey(db, quiet(), other.emailKey)).toMatchObject({ on: true });
  });
});
