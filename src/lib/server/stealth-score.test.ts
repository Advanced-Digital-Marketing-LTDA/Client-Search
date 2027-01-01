import { and, eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { communityKey, platformOf } from '#lib/search/communities.js';
import { actions } from '../../routes/app/finds/[id]/+page.server.js';
import { markDone } from './actions.js';
import { saveDevice } from './alerts/devices.js';
import { EMAIL_JOB } from './alerts/email.js';
import { PUSH_JOB } from './alerts/push.js';
import { pickTasks } from './alerts/tasks.js';
import { TELEGRAM_JOB } from './alerts/telegram.js';
import { createSession } from './auth/sessions.js';
import { createUser } from './auth/users.js';
import { guarded, lockOf, ordinaryNeeded, platformsOf, setRatio, setStealth } from './communities.js';
import type { Database, Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { clients, findScores, jobs, memberships, notifications, searches, telegramChats, workspaceFinds } from './db/schema.js';
import { jobHandlers } from './jobs/kinds.js';
import { createMailer } from './mail/mailer.js';
import { escapeHtml } from './mail/messages.js';
import { found, newOwner, TEST_PUSH, type Owned } from './testing/alerts.js';
import { ORIGIN, uniqueEmail } from './testing/auth.js';
import { addPost, joinAt } from './testing/communities.js';
import { newWorkspace, newWorkspaceFind, randomHash } from './testing/finds.js';
import { unseen } from './testing/jobs.js';
import { captureLogs } from './testing/log-capture.js';
import { newPushBrowser } from './testing/push-browser.js';
import { startSearchStandIn, type SearchStandIn } from './testing/search-stand-in.js';
import { answerAsTelegram, TEST_BOT_TOKEN, type TestBot } from './testing/telegram.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from './testing/web.js';

let app: WebApp;
let service: SearchStandIn;
let telegram: TestBot;
beforeAll(async () => {
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' });
  service = await startSearchStandIn();
  telegram = answerAsTelegram(service);
});
afterAll(async () => {
  await app.close();
  await service.close();
});

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;

/** The owner's rule: stealth mode leaves a find open when it scores less than this. */
const LOCKED_SCORE = 50;
const openScore = fc.integer({ min: 0, max: LOCKED_SCORE - 1 });
const lockedScore = fc.integer({ min: LOCKED_SCORE, max: 100 });
const anyScore = fc.oneof(openScore, lockedScore);

const word = fc.stringMatching(/^[bcdfghjklmnpqrst]{5,10}$/);
const onSite = (url: (name: string) => string, site = 'web') => word.map(name => ({ url: url(name), site }));
/** A post in a community, on any kind of platform. */
const anyPlace = fc.oneof(
  onSite(name => `https://www.reddit.com/r/${name}/comments/0`),
  onSite(name => `https://www.facebook.com/groups/${name}/posts/1`),
  onSite(name => `https://www.linkedin.com/groups/${name}/posts/1`),
  onSite(name => `https://x.com/${name}/status/1`),
  onSite(name => `https://news.ycombinator.com/item?id=${name}`),
  onSite(name => `https://${name}.social/@a/1`, 'mastodon')
);
type Place = { url: string; site: string };
const platformKeyOf = (place: Place) => platformOf(communityKey(place)!).key;

/** Puts a workspace in stealth mode with one community, whose platform takes `ratio` ordinary interactions. */
async function stealthIn(tx: Queryable, workspaceId: string, { place, ratio }: { place: Place; ratio: number }) {
  await setStealth({ db: tx, logger: quiet(), now: new Date() }, workspaceId, true);
  const communityId = await joinAt(tx, workspaceId, place.url, place.site);
  expect(await setRatio(tx, quiet(), { workspaceId, platform: platformKeyOf(place), ratio })).toBe(true);
  return communityId;
}

const putIn = (tx: Queryable, workspaceId: string, { findId, communityId }: { findId: string; communityId: string }) =>
  tx.update(workspaceFinds).set({ communityId }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)));

/** A new workspace in stealth mode with finds of these scores in one community. */
async function stealthWith(workspaceId: string, { place, ratio, scores }: { place: Place; ratio: number; scores: readonly number[] }) {
  const communityId = await stealthIn(db(), workspaceId, { place, ratio });
  const finds = [];
  for (const intent of scores) {
    const find = await newWorkspaceFind(db(), workspaceId);
    await putIn(db(), workspaceId, { findId: find.id, communityId });
    await db().update(findScores).set({ intent }).where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, find.id)));
    finds.push(find);
  }
  return { communityId, finds };
}

let clock = Date.now();
/** Marks a find or an ordinary post done, each later than the one before. */
const done = async (tx: Queryable, workspaceId: string, target: { findId: string } | { postId: string }) => {
  const marked = await markDone({ db: tx, logger: quiet(), now: new Date((clock += 60_000)) }, { workspaceId, ...target }, { type: 'comment', clientId: null, ownUrl: null });
  expect(marked).toBe('done');
};
const takePart = async (tx: Queryable, community: { workspaceId: string; communityId: string }, times: number) => {
  for (let i = 0; i < times; i++) await done(tx, community.workspaceId, { postId: await addPost(tx, community, randomHash()) });
};
const isLocked = async (tx: Queryable, workspaceId: string, findId: string) => (await lockOf(tx, quiet(), workspaceId, findId)) !== null;

/** Takes part until a find opens, and returns how many ordinary interactions that took: never more than `most`. */
async function openUp(tx: Queryable, { findId, most, ...community }: { workspaceId: string; communityId: string; findId: string; most: number }) {
  let spent = 0;
  while (await isLocked(tx, community.workspaceId, findId)) {
    expect(spent).toBeLessThan(most);
    await takePart(tx, community, 1);
    spent += 1;
  }
  return spent;
}

describe('which finds stealth mode locks', () => {
  it('locks by the score, and needs as many ordinary interactions as opening each locked find takes', async () => {
    await fc.assert(
      fc.asyncProperty(anyPlace, fc.integer({ min: 1, max: 4 }), fc.array(anyScore, { minLength: 1, maxLength: 4 }), fc.nat(5), async (place, ratio, scores, before) => {
        const { id: workspaceId } = await newWorkspace(db());
        const { communityId, finds } = await stealthWith(workspaceId, { place, ratio, scores });
        const community = { workspaceId, communityId };
        await takePart(db(), community, before);
        const shown = await guarded(db(), quiet(), workspaceId, finds);
        for (const [index, find] of finds.entries()) {
          const locked = scores[index]! >= LOCKED_SCORE && before < ratio;
          expect(await isLocked(db(), workspaceId, find.id)).toBe(locked);
          expect(shown[index]!.url).toBe(locked ? null : find.url);
        }
        const needed = (await ordinaryNeeded(db(), quiet(), workspaceId, finds.map(({ id }) => id))).get(communityId) ?? 0;
        let spent = 0;
        for (const [index, find] of finds.entries()) {
          if (scores[index]! < LOCKED_SCORE) continue;
          spent += await openUp(db(), { ...community, findId: find.id, most: ratio });
          await done(db(), workspaceId, { findId: find.id });
        }
        expect(spent).toBe(needed);
      }),
      { numRuns: 40 }
    );
  }, 60_000);

  it('starts the count again with a sales reply to a locked find’s score, and leaves it after any other', async () => {
    /** An ordinary interaction, or a sales reply to a find of some score. */
    const step = fc.oneof(fc.constant(null), anyScore);
    await fc.assert(
      fc.asyncProperty(anyPlace, fc.integer({ min: 1, max: 4 }), lockedScore, fc.array(step, { minLength: 1, maxLength: 8 }), async (place, ratio, waiting, steps) => {
        const { id: workspaceId } = await newWorkspace(db());
        const { communityId, finds } = await stealthWith(workspaceId, { place, ratio, scores: [waiting, ...steps.filter(score => score !== null)] });
        const [held, ...toReply] = finds;
        let before = { ordinary: 0, replies: 0 };
        for (const score of steps) {
          if (score === null) await takePart(db(), { workspaceId, communityId }, 1);
          else await done(db(), workspaceId, { findId: toReply.shift()!.id });
          const { ordinary, replies } = single(await platformsOf(db(), quiet(), workspaceId));
          if (score === null) expect({ ordinary, replies }).toEqual({ ordinary: before.ordinary + 1, replies: before.replies });
          else expect({ ordinary, replies }).toEqual({ ordinary: score < LOCKED_SCORE ? before.ordinary : 0, replies: before.replies + 1 });
          expect(await isLocked(db(), workspaceId, held!.id)).toBe(ordinary < ratio);
          before = { ordinary, replies };
        }
      }),
      { numRuns: 60 }
    );
  }, 60_000);
});

/** What a new user with one find of this score is answered by its page's form actions, with stealth mode on or off. */
async function answers({ place, ratio, score, stealth }: { place: Place; ratio: number; score: number; stealth: boolean }) {
  const user = await createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db().select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  const id = single((await stealthWith(workspaceId, { place, ratio, scores: [score] })).finds).id;
  await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, stealth);
  const post = async (handler: unknown, form: Record<string, string>) => {
    const event = await webEvent(app.connection, `/app/finds/${id}`, { method: 'POST', token: await tokenFor(app.connection, user), form });
    Object.assign(event, { params: { id } });
    return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
  };
  return { reply: await post(actions.reply, {}), done: await post(actions.done, { type: 'comment', client: '', link: '' }) };
}

describe('the form actions of a find in stealth mode', () => {
  it('answers as with stealth mode off for an open find’s score, and refuses a locked one', async () => {
    await fc.assert(
      fc.asyncProperty(anyPlace, fc.integer({ min: 1, max: 50 }), anyScore, async (place, ratio, score) => {
        const off = await answers({ place, ratio, score, stealth: false });
        const on = await answers({ place, ratio, score, stealth: true });
        expect(off.done).toHaveProperty('data');
        if (score < LOCKED_SCORE) expect(on).toEqual(off);
        else {
          expect(on.done).toHaveProperty('failure.status', 409);
          expect(on.reply).toEqual(on.done);
          expect(on.reply).not.toEqual(off.reply);
        }
      }),
      { numRuns: 25 }
    );
  }, 60_000);
});

/** The numbers a line of a message states. */
const numbersIn = (line: string) => (line.match(/\d[\d,]*/g) ?? []).map(number => Number(number.replaceAll(',', '')));

/** A client whose tasks are due, of an owner with a signed-in device and a chat. */
async function alerted(tx: Queryable, { name, chatId, now }: { name: string; chatId: number; now: Date }) {
  const owner = await newOwner(tx);
  const { session } = await createSession(tx, quiet(), owner.userId, 'signed_in', now);
  const phone = newPushBrowser(service.origin);
  service.respond(phone.path, () => ({ status: 201 }));
  await saveDevice(tx as Database, quiet(), session, null, phone.subscription, now);
  await tx.insert(telegramChats).values({ userId: owner.userId, chatId, createdAt: now });
  const { workspaceId } = owner;
  const client = single(await tx.insert(clients).values({ workspaceId, name, tasksPerDay: 10, hour: now.getUTCHours(), timeZone: 'UTC', nextAt: now, notify: true, email: true }).returning());
  const search = single(await tx.insert(searches).values({ workspaceId, clientId: client.id, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', minScore: 0 }).returning());
  return { owner, phone, search, clientId: client.id };
}

/** The one item of a list that must have exactly one, such as the messages a channel was given. */
function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0]!;
}

/** Sends the messages queued for an owner, as the worker does, and returns what each channel was given. */
async function sent(tx: Queryable, { owner, phone, chatId, now }: { owner: Owned; phone: ReturnType<typeof newPushBrowser>; chatId: number; now: Date }) {
  const ids = (await tx.select({ id: notifications.id }).from(notifications).where(eq(notifications.workspaceId, owner.workspaceId))).map(({ id }) => id);
  const mine = (await tx.select().from(jobs).where(inArray(jobs.kind, [EMAIL_JOB, PUSH_JOB, TELEGRAM_JOB]))).filter(job => ids.includes((job.payload as { notificationId: string }).notificationId));
  const mailer = createMailer(app.catcher.url, 'ClientSearch <alerts@clientsearch.example>', quiet());
  const settings = { mailer, origin: ORIGIN, push: TEST_PUSH, telegram: { endpoint: service.origin, keys: { mode: 'hosted' as const, appKeys: { telegram: { botToken: TEST_BOT_TOKEN } }, sealKey: Buffer.alloc(32, 6) } } };
  const runner = { keys: settings.telegram.keys, endpoints: {} as never, sources: {} as never, claude: '', camera: '' };
  const handlers = jobHandlers(tx as Database, runner, settings, null);
  for (const job of mine) await handlers[job.kind]!(job.payload, { job: { ...job, attempt: 1, lockedBy: 'stealth-test', lockedUntil: now }, logger: quiet(), now, signal: new AbortController().signal });
  const mail = only(app.catcher.messages().filter(each => each.to.includes(owner.email)));
  const pushed = only(service.received().filter(request => request.path === phone.path));
  const chat = only(telegram.sent().filter(message => message.chat_id === chatId));
  return { mail, push: phone.read(pushed).body.split('\n'), telegram: String(chat.text).split('\n') };
}

/** A platform with finds of a client's next tasks: those stealth mode locks and those it leaves open. */
const taskPlatform = (locked: { minLength: number; maxLength: number }, open: { maxLength: number }) =>
  fc.record({ place: anyPlace, ratio: fc.integer({ min: 1, max: 5 }), before: fc.nat(), locked: fc.array(lockedScore, locked), open: fc.array(openScore, open) });
type TaskPlatform = ReturnType<typeof taskPlatform> extends fc.Arbitrary<infer T> ? T : never;

const TITLE = 'Need a pool';
const clientName = fc.string({ unit: fc.constantFrom('a', 'b', '&', '<', '>', '"'), minLength: 3, maxLength: 12 });
let chats = 0;

/** Gives a client's search new finds on a platform, some of their ordinary interactions done already. */
async function newTasks(tx: Queryable, search: { id: string; workspaceId: string }, { place, ratio, before, locked, open }: TaskPlatform) {
  const { workspaceId } = search;
  const communityId = await stealthIn(tx, workspaceId, { place, ratio });
  const ids: string[] = [];
  for (const score of [...locked, ...open]) ids.push(await found(tx, search, new Date(Date.now() - 3_600_000), { score, title: TITLE }));
  for (const findId of ids) await putIn(tx, workspaceId, { findId, communityId });
  await takePart(tx, { workspaceId, communityId }, before % ratio);
  return { tasks: ids.length, waiting: { workspaceId, communityId, findId: ids[0]!, most: ratio } };
}

/** The line about stealth mode in an email, which every channel must carry: ahead of the tasks when there is a list of them. */
function sharedLine(got: Awaited<ReturnType<typeof sent>>, { name, tasks }: { name: string; tasks: number }) {
  const line = got.mail.text.split('\n\n')[1]!;
  expect(got.mail.html).toContain(`<p>${escapeHtml(line)}</p>`);
  expect(got.mail.html).toContain(escapeHtml(name));
  for (const lines of [got.push, got.telegram]) {
    expect(lines).toContain(line);
    if (tasks > 1) expect(lines.indexOf(line)).toBeLessThan(lines.findIndex(each => each.includes(TITLE)));
  }
  return line;
}

/** Picks and sends a client's tasks on these platforms, and returns the line sent with how many ordinary interactions opening the locked finds then takes. */
async function messagesFor(given: readonly TaskPlatform[], name: string) {
  let result = { line: '', spent: 0 };
  await unseen(db(), async tx => {
    const now = new Date();
    const chatId = (chats += 1);
    const { owner, phone, search, clientId } = await alerted(tx, { name, chatId, now });
    const added = [];
    for (const platform of given) added.push(await newTasks(tx, search, platform));
    const tasks = added.reduce((total, each) => total + each.tasks, 0);
    expect(await pickTasks(tx, quiet(), clientId, now)).toEqual({ messages: 3, finds: tasks });
    const line = sharedLine(await sent(tx, { owner, phone, chatId, now }), { name, tasks });
    let spent = 0;
    for (const { waiting } of added) spent += await openUp(tx, waiting);
    result = { line, spent };
  });
  return result;
}

describe('the messages of a client’s tasks in stealth mode', () => {
  it('state on every channel how many ordinary interactions open the one task', async () => {
    const one = taskPlatform({ minLength: 1, maxLength: 1 }, { maxLength: 0 });
    await fc.assert(
      fc.asyncProperty(one, clientName, async (platform, name) => {
        const { line, spent } = await messagesFor([platform], name);
        expect(numbersIn(line)).toEqual([spent]);
        expect(line).toContain(platformOf(communityKey(platform.place)!).name);
      }),
      { numRuns: 6 }
    );
  }, 60_000);

  it('state on every channel, before a list of tasks, how many open a locked find on each platform', async () => {
    const platform = taskPlatform({ minLength: 1, maxLength: 2 }, { maxLength: 1 });
    const several = fc.uniqueArray(platform, { minLength: 1, maxLength: 3, selector: ({ place }) => platformKeyOf(place) }).filter(given => given.flatMap(({ locked, open }) => [...locked, ...open]).length > 1);
    await fc.assert(
      fc.asyncProperty(several, clientName, async (given, name) => {
        const { line, spent } = await messagesFor(given, name);
        expect(numbersIn(line)).toEqual(given.length === 1 ? [spent] : [spent, given.length]);
      }),
      { numRuns: 12 }
    );
  }, 60_000);
});
