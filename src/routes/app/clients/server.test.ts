import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { emailFields } from '#lib/server/alerts/settings.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import type { ClientForm, ClientValues } from '#lib/server/client-actions.js';
import { clientDays, clients, clientTasks, memberships, notifications, searches, telegramChats, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import { single } from '#lib/server/db/rows.js';
import { found } from '#lib/server/testing/alerts.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { setRatio, setStealth } from '#lib/server/communities.js';
import { addPost, joinAt } from '#lib/server/testing/communities.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions as listActions, load as loadList } from './+page.server.js';
import { load as loadTasks } from './[id]/+page.server.js';
import { actions as editActions, load as loadEdit } from './[id]/edit/+page.server.js';
import { actions as newActions, load as loadNew } from './new/+page.server.js';

let app: WebApp;
// Clients saved here are due after every client the alert tests dispatch.
const START = new Date('2450-01-01T00:00:00.000Z');
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  app = await startWebApp();
});
afterEach(() => vi.setSystemTime(START));
afterAll(async () => {
  await app.close();
  vi.useRealTimers();
});

const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
const db = () => app.connection.db;
const newUser = () => createUser(db(), captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const workspaceIdOf = async (user: User) => single(await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id))).id;
const newSearch = async (user: User, overrides: Partial<typeof searches.$inferInsert> = {}) =>
  single(await db().insert(searches).values({ workspaceId: await workspaceIdOf(user), name: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: START, ...overrides }).returning());
const storedClients = async (user: User) => db().select().from(clients).where(eq(clients.workspaceId, await workspaceIdOf(user))).orderBy(asc(clients.createdAt), asc(clients.name));
const storedSearch = async (id: string) => single(await db().select().from(searches).where(eq(searches.id, id)));

const fields = (overrides: Partial<ClientValues> = {}): ClientValues => ({ name: 'Acme', tasksPerDay: '2', hour: '9', timeZone: 'America/Sao_Paulo', notify: true, email: false, searches: [], had: [], ...overrides });
/** The fields as a browser sends them: a checkbox only when it is ticked. */
const pairs = ({ notify, email, searches: picked, had, ...texts }: ClientValues): [string, string][] => [...Object.entries(texts), ...(notify ? [['notify', 'on'] as [string, string]] : []), ...(email ? [['email', 'on'] as [string, string]] : []), ...picked.map((id): [string, string] => ['searches', id]), ...had.map((id): [string, string] => ['had', id])];

async function ask(handler: unknown, user: User | undefined, { id, form }: { id?: string; form?: Record<string, string> | [string, string][] } = {}): Promise<Outcome> {
  const event = await webEvent(app.connection, '/app/clients', { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  if (id !== undefined) Object.assign(event, { params: { id } });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
const add = (user: User, values = fields()) => ask(newActions.default, user, { form: pairs(values) });
const change = (user: User, id: string, values: ClientValues) => ask(editActions.default, user, { id, form: pairs(values) });
const formIn = (outcome: Outcome) => (outcome as { data: { clientForm: ClientForm } }).data.clientForm;
/** Adds a client through its page and returns its row. */
async function added(user: User, values = fields()) {
  const outcome = await add(user, values);
  const row = single((await storedClients(user)).filter(({ id }) => JSON.stringify(outcome).includes(id)));
  expect(outcome).toEqual({ redirect: { status: 303, location: `/app/clients/${row.id}` } });
  return row;
}

describe('adding a client', () => {
  it('starts from one task a day at nine and lists the workspace’s searches, with whose they are and which alert', async () => {
    const user = await newUser();
    const plain = await newSearch(user, { createdAt: START });
    const loud = await newSearch(user, { name: 'Spas', notifySince: START, createdAt: new Date(START.getTime() + 1) });
    const mailing = await newSearch(user, { ...emailFields({ frequency: '1h' }, START), createdAt: new Date(START.getTime() + 2) });
    await newSearch(await newUser());
    const { id: clientId } = await added(user, fields({ searches: [plain.id] }));
    const form = formIn(await ask(loadNew, user));
    expect(form.values).toEqual({ name: '', tasksPerDay: '1', hour: '9', timeZone: '', notify: true, email: false, searches: [], had: [] });
    expect(form.searches).toEqual([{ id: plain.id, name: 'Pools', otherClient: 'Acme', alerts: false }, { id: loud.id, name: 'Spas', otherClient: null, alerts: true }, { id: mailing.id, name: 'Pools', otherClient: null, alerts: true }]);
    // Its own form ticks it, and does not say it is another's.
    const edit = formIn(await ask(loadEdit, user, { id: clientId }));
    expect(edit.values).toEqual(fields({ searches: [plain.id], had: [plain.id] }));
    expect(edit.searches[0]).toMatchObject({ otherClient: null });
  });

  it('stores it with its next hour, and has its searches send no alerts of their own', async () => {
    const user = await newUser();
    const search = await newSearch(user, { ...emailFields({ frequency: '1h' }, START), emailPausedAt: START, notifySince: START });
    const untouched = await newSearch(user, { notifySince: START });
    for (const tasksPerDay of ['1', '10']) expect(await added(await newUser(), fields({ tasksPerDay }))).toMatchObject({ tasksPerDay: Number(tasksPerDay) });
    const row = await added(user, fields({ name: ' Acme ', email: true, notify: false, searches: [search.id, search.id] }));
    expect(row).toMatchObject({ name: 'Acme', tasksPerDay: 2, hour: 9, timeZone: 'America/Sao_Paulo', notify: false, email: true, nextAt: new Date('2450-01-01T12:00:00.000Z') });
    expect(await storedSearch(search.id)).toMatchObject({ clientId: row.id, emailFrequency: null, emailNextAt: null, emailPausedAt: null, notifySince: null });
    expect(await storedSearch(untouched.id)).toEqual(untouched);
  });

  it('refuses fields that are not right and keeps what was typed', async () => {
    const user = await newUser();
    const wrong = fields({ name: ' ', tasksPerDay: '0', hour: '24', timeZone: 'Nowhere', searches: ['x'] });
    const TASKS = 'Use a whole number from 1 to 10.';
    expect(await add(user, wrong)).toEqual({ failure: { status: 400, data: { errors: { name: 'Name this client.', tasksPerDay: TASKS, hour: 'Pick an hour.', timeZone: 'Pick your time zone.', searches: 'Pick from the list.' }, values: wrong } } });
    expect(await ask(newActions.default, user, { form: {} })).toMatchObject({ failure: { status: 400 } });
    for (const tasksPerDay of ['11', '1.5', '-1', '', '1e1']) expect(await add(user, fields({ tasksPerDay }))).toMatchObject({ failure: { data: { errors: { tasksPerDay: TASKS } } } });
    expect(await add(user, fields({ name: 'a'.repeat(101) }))).toMatchObject({ failure: { data: { errors: { name: 'Use at most 100 characters.' } } } });
    expect(await storedClients(user)).toEqual([]);
  });

  it('stores nothing with a search of another workspace or one that is gone', async () => {
    const user = await newUser();
    const theirs = await newSearch(await newUser(), { notifySince: START });
    const mine = await newSearch(user, { notifySince: START });
    for (const other of [theirs.id, randomUUID()]) expect(await add(user, fields({ searches: [mine.id, other] }))).toMatchObject({ failure: { status: 409, data: { errors: { searches: 'A search you picked is not there any more. Check the list and save again.' } } } });
    expect(await storedClients(user)).toEqual([]);
    expect([await storedSearch(theirs.id), await storedSearch(mine.id)]).toEqual([theirs, mine]);
  });
});

describe('editing a client', () => {
  it('leaves it the searches picked last of those its form showed, whatever it had before', async () => {
    const user = await newUser();
    const all = [await newSearch(user), await newSearch(user), await newSearch(user)].map(({ id }) => id);
    const [one, two] = [await added(user), await added(user, fields({ name: 'Best' }))];
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ second: fc.boolean(), picked: fc.subarray(all) }), { minLength: 1, maxLength: 4 }), async steps => {
        const owners = new Map<string, string | null>();
        for (const id of all) owners.set(id, (await storedSearch(id)).clientId);
        for (const { second, picked } of steps) {
          const { id } = second ? two : one;
          expect(await change(user, id, fields({ searches: picked, had: all.filter(search => owners.get(search) === id) }))).toMatchObject({ redirect: { status: 303 } });
          for (const search of all) if (picked.includes(search)) owners.set(search, id);
          else if (owners.get(search) === id) owners.set(search, null);
        }
        for (const id of all) expect((await storedSearch(id)).clientId).toBe(owners.get(id));
      }),
      { numRuns: 15 }
    );
  }, 60_000);

  it('keeps a search it was given while its form was open, and lets go of none of another client', async () => {
    const user = await newUser();
    const [before, since, others] = [await newSearch(user), await newSearch(user), await newSearch(user)];
    const row = await added(user, fields({ searches: [before.id] }));
    const other = await added(user, fields({ name: 'Best', searches: [others.id] }));
    await db().update(searches).set({ clientId: row.id }).where(eq(searches.id, since.id));
    expect(await change(user, row.id, fields({ had: [before.id, others.id] }))).toMatchObject({ redirect: { status: 303 } });
    expect(await Promise.all([before, since, others].map(async ({ id }) => (await storedSearch(id)).clientId))).toEqual([null, row.id, other.id]);
    expect(await change(user, row.id, fields({ had: ['x'] }))).toMatchObject({ failure: { status: 400, data: { errors: { had: 'Open this form again.' } } } });
  });

  it('waits for the next day when it had its tasks of this one, whatever its new hour', async () => {
    const user = await newUser();
    const { id } = await added(user);
    await db().insert(clientDays).values({ clientId: id, day: '2450-01-01', wanted: 2, picked: 0 });
    await change(user, id, fields({ hour: '15', timeZone: 'UTC' }));
    expect(single(await storedClients(user)).nextAt).toEqual(new Date('2450-01-02T15:00:00.000Z'));
  });

  it('moves its next tasks to the new hour, but keeps those that are due', async () => {
    const user = await newUser();
    const { id } = await added(user);
    const nextAt = async () => single(await storedClients(user)).nextAt;
    await change(user, id, fields({ hour: '15', timeZone: 'UTC' }));
    expect(await nextAt()).toEqual(new Date('2450-01-01T15:00:00.000Z'));
    vi.setSystemTime(new Date('2450-01-01T15:00:00.000Z'));
    await change(user, id, fields({ hour: '20', timeZone: 'UTC', name: 'Acme Inc' }));
    expect(await nextAt()).toEqual(new Date('2450-01-01T15:00:00.000Z'));
    expect(await storedClients(user)).toMatchObject([{ name: 'Acme Inc', hour: 20 }]);
  });
});

describe('the list of clients', () => {
  it('shows each with its searches and how its last day went', async () => {
    const user = await newUser();
    const search = await newSearch(user);
    const row = await added(user, fields({ searches: [search.id] }));
    await db().insert(clientDays).values([{ clientId: row.id, day: '2449-12-30', wanted: 1, picked: 1 }, { clientId: row.id, day: '2449-12-31', wanted: 2, picked: 1 }]);
    const failedAt = new Date(START.getTime() - 1);
    await db().insert(notifications).values({ workspaceId: row.workspaceId, clientId: row.id, channel: 'email', createdAt: failedAt, failedAt });
    await added(await newUser());
    const shownNow = await ask(loadList, user);
    expect(shownNow).toEqual({ data: { wait: 'every', reachable: false, clients: [{ id: row.id, name: 'Acme', tasksPerDay: 2, at: '9:00 AM (America/Sao Paulo)', notify: true, email: false, searches: [{ id: search.id, name: 'Pools', paused: true, keyless: [] }], last: { day: '2449-12-31', wanted: 2, picked: 1 }, emailFailedAt: failedAt }] } });
  });

  it('says what its searches wait for and whether its notifications reach anyone, as the page of its tasks does', async () => {
    const user = await newUser();
    const search = await newSearch(user, { routes: [{ provider: 'perplexity', sites: ['reddit'] }] });
    const row = await added(user, fields({ searches: [search.id] }));
    const failedAt = new Date(START.getTime() - 1);
    await db().insert(notifications).values({ workspaceId: row.workspaceId, clientId: row.id, channel: 'email', createdAt: failedAt, failedAt });
    const standing = async () => {
      type Shown = { searches: { keyless: string[] }[]; emailFailedAt: Date | null };
      const { data: list } = (await ask(loadList, user)) as { data: { wait: string; reachable: boolean; clients: Shown[] } };
      const { data: own } = (await ask(loadTasks, user, { id: row.id })) as { data: { wait: string; reachable: boolean; client: Shown } };
      const [ofList, ofPage] = [{ ...list, client: single(list.clients) }, own].map(({ wait, reachable, client }) => ({ wait, reachable, keyless: client.searches.map(({ keyless }) => keyless), emailFailedAt: client.emailFailedAt }));
      expect(ofPage).toEqual(ofList);
      return ofPage;
    };
    expect(await standing()).toEqual({ wait: 'every', reachable: false, keyless: [[]], emailFailedAt: failedAt });
    await db().update(workspaces).set({ lifetimeAt: START }).where(eq(workspaces.id, row.workspaceId));
    await db().insert(telegramChats).values({ userId: user.id, chatId: 2450, createdAt: START });
    expect(await standing()).toEqual({ wait: 'none', reachable: true, keyless: [['Perplexity', 'Anthropic (Claude)']], emailFailedAt: failedAt });
  });

  it('deletes a client and its tasks, and keeps its searches', async () => {
    const user = await newUser();
    const search = await newSearch(user);
    const row = await added(user, fields({ searches: [search.id] }));
    expect(await ask(listActions.delete, user, { form: { client: row.id } })).toEqual({ data: { deleted: true } });
    expect(await storedClients(user)).toEqual([]);
    expect(await storedSearch(search.id)).toEqual(search);
    expect(await ask(listActions.delete, user, { form: { client: row.id } })).toMatchObject({ failure: { status: 404, data: { errors: { form: 'That client is not there any more.' } } } });
    expect(await ask(listActions.delete, user, { form: { client: 'x' } })).toMatchObject({ failure: { status: 400 } });
  });
});

describe('the tasks of a client', () => {
  it('are shown by day, the newest first, each day’s best first, for the last two weeks', async () => {
    const user = await newUser();
    const search = await newSearch(user);
    const row = await added(user, fields({ searches: [search.id] }));
    const days = Array.from({ length: 15 }, (_each, at) => `2449-12-${String(at + 10)}`);
    await db().insert(clientDays).values(days.map(day => ({ clientId: row.id, day, wanted: 2, picked: 2 })));
    const task = async (day: string, score: number) => {
      const findId = await found(db(), search, START, { score, title: `Pool ${score}` });
      await db().insert(clientTasks).values({ workspaceId: row.workspaceId, findId, clientId: row.id, day });
      return findId;
    };
    const shared = await task('2449-12-24', 80);
    // Another workspace works on the same post, which shows here once and as this one left it.
    await found(db(), await newSearch(await newUser(), { name: 'Theirs' }), START, { id: shared, score: 99, status: 'opened' });
    await task('2449-12-24', 95);
    await task('2449-12-10', 99);
    await task('2449-12-11', 70);
    const all = (await ask(loadTasks, user, { id: row.id })) as { data: { days: { day: string; tasks: { title: string }[] }[] } };
    const { data } = all;
    expect(data).toMatchObject({ client: { name: 'Acme', tasksPerDay: 2, notify: true, nextAt: new Date('2450-01-01T12:00:00.000Z'), searches: [{ name: 'Pools', paused: true }] } });
    expect(data.days.map(({ day }) => day)).toEqual(days.slice(1).reverse());
    expect(data.days.filter(({ tasks }) => tasks.length > 0).map(({ day, tasks }) => [day, tasks.map(({ title }) => title)])).toEqual([['2449-12-24', ['Pool 95', 'Pool 80']], ['2449-12-11', ['Pool 70']]]);
    expect(data.days.find(({ day }) => day === '2449-12-24')).toMatchObject({ wanted: 2, picked: 2, tasks: [{}, { status: 'new' }] });
    // They stay when the search that found them goes.
    await db().delete(searches).where(eq(searches.id, search.id));
    expect(((await ask(loadTasks, user, { id: row.id })) as typeof all).data.days.map(({ tasks }) => tasks.length)).toEqual(data.days.map(({ tasks }) => tasks.length));
  });
});

describe('the tasks of a client in stealth mode', () => {
  it('say where they are locked, with the ordinary posts to answer first, unless they need no reply any more', async () => {
    const user = await newUser();
    const search = await newSearch(user);
    const { id, workspaceId } = await added(user, fields({ searches: [search.id] }));
    const [pools, onX] = [await joinAt(db(), workspaceId), await joinAt(db(), workspaceId, 'https://x.com/ana/status/1')];
    await db().insert(clientDays).values({ clientId: id, day: '2449-12-31', wanted: 4, picked: 4 });
    const task = async (communityId: string | null, score: number, status: 'new' | 'opened' | 'lost' | 'hidden') => {
      const findId = await found(db(), search, START, { score, title: `Pool ${score}` });
      await db().update(workspaceFinds).set({ communityId, status, statusBeforeHidden: status === 'hidden' ? 'new' : null }).where(eq(workspaceFinds.findId, findId));
      await db().insert(clientTasks).values({ workspaceId, findId, clientId: id, day: '2449-12-31' });
    };
    await task(pools, 95, 'new');
    await task(pools, 94, 'opened');
    await task(null, 93, 'new');
    await task(onX, 92, 'lost');
    await task(onX, 91, 'hidden');
    await setRatio(db(), captureLogs().logger, { workspaceId, platform: 'reddit.com/r/pools', ratio: 2 });
    await addPost(db(), { workspaceId, communityId: pools }, 'green');
    interface Page {
      first: { name: string; posts: { title: string }[] }[];
      days: { tasks: { title: string; url: string | null; place: { name: string } | null }[] }[];
    }
    const page = async () => ((await ask(loadTasks, user, { id })) as { data: Page }).data;
    const open = await page();
    expect(open.first).toEqual([]);
    expect(single(open.days).tasks.every(({ url }) => url !== null)).toBe(true);
    await setStealth({ db: db(), logger: captureLogs().logger, now: START }, workspaceId, true);
    const locked = await page();
    expect(locked.first).toMatchObject([{ key: 'reddit.com/r/pools', name: 'r/pools', ratio: 2, ordinary: 0, posts: [{ title: 'green', community: 'r/pools' }] }]);
    // A lost one asks for nothing first, but its link stays locked on purpose: no status opens it.
    const shown = single(locked.days).tasks.map(({ title, url, place }) => ({ title, open: url !== null, place: place?.name ?? null }));
    expect(shown.slice(0, 4)).toEqual([{ title: 'Pool 95', open: false, place: 'r/pools' }, { title: 'Pool 94', open: false, place: 'r/pools' }, { title: 'Pool 93', open: true, place: null }, { title: 'Pool 92', open: false, place: 'X' }]);
  });
});

describe('who may see and change clients', () => {
  it('is only the owner of their workspace', async () => {
    const [owner, stranger, member] = [await newUser(), await newUser(), await newUser()];
    const row = await added(owner);
    await db().delete(memberships).where(eq(memberships.userId, member.id));
    await db().insert(memberships).values({ workspaceId: row.workspaceId, userId: member.id, role: 'member' });
    for (const load of [loadTasks, loadEdit]) expect(await ask(load, stranger, { id: row.id })).toEqual(NOT_FOUND);
    for (const id of [randomUUID(), 'x']) expect(await ask(loadTasks, owner, { id })).toEqual(NOT_FOUND);
    expect(await change(stranger, row.id, fields({ name: 'Mine' }))).toEqual(NOT_FOUND);
    expect(await ask(listActions.delete, stranger, { form: { client: row.id } })).toMatchObject({ failure: { status: 404 } });
    const refused = { error: { status: 403, message: 'Only the workspace’s owner can see and change its clients.' } };
    const everything = (user: User | undefined) => Promise.all([ask(loadList, user), ask(loadNew, user), ask(loadTasks, user, { id: row.id }), ask(loadEdit, user, { id: row.id }), ask(newActions.default, user, { form: pairs(fields()) }), ask(editActions.default, user, { id: row.id, form: pairs(fields()) }), ask(listActions.delete, user, { form: { client: row.id } })].map(each => each.catch(String)));
    for (const outcome of await everything(member)) expect(outcome).toEqual(refused);
    for (const outcome of await everything(undefined)) expect(JSON.stringify(outcome)).toContain('A guarded route ran without a session');
    expect(await storedClients(owner)).toEqual([row]);
  });
});
