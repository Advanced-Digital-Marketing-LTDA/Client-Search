import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import * as fc from 'fast-check';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { markDone, undoDone, type DoneFields } from '#lib/server/actions.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { deleteClient } from '#lib/server/clients.js';
import { setRatio } from '#lib/server/communities.js';
import type { Queryable } from '#lib/server/db/client.js';
import { single } from '#lib/server/db/rows.js';
import { actions, clientReports, clients, communityPosts, finds, findScores, memberships, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import { jobHandlers } from '#lib/server/jobs/kinds.js';
import { actionFacts, doneText } from '#lib/reports.js';
import { monthText } from '#lib/text.js';
import { reportCsv, reportPdf } from '#lib/server/report-files.js';
import { groupOf, makeReports, type Report } from '#lib/server/reports.js';
import { ORIGIN, uniqueEmail } from '#lib/server/testing/auth.js';
import { addPost, joinAt } from '#lib/server/testing/communities.js';
import { appConnection } from '#lib/server/testing/database.js';
import { newWorkspaceFind } from '#lib/server/testing/finds.js';
import { whileHeld } from '#lib/server/testing/locks.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions as findActions, load as loadFind } from '../app/finds/[id]/+page.server.js';
import { load as loadClient } from '../app/clients/[id]/+page.server.js';
import { actions as reportActions, load as loadReport } from '../app/clients/[id]/reports/[month]/+page.server.js';
import { GET as getCsv } from '../app/clients/[id]/reports/[month]/csv/+server.js';
import { GET as getPdf } from '../app/clients/[id]/reports/[month]/pdf/+server.js';
import { load as loadShared } from './+page.server.js';

/*
 * Making reports makes every client's that is due in the shared test database, so these tests do things and make
 * reports in the 1960s: whatever other files mark done is later, so none of it is ever due here.
 */
const WAITER = 'clientsearch-reports-waiter';
let app: WebApp;
const waiting = appConnection(WAITER);
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => Promise.all([app.close(), waiting.pool.end()]));

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;
const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its clients.' } };
const NO_REPORT = { failure: { status: 404, data: { errors: { form: 'There is no final report of this month to share.' }, values: {} } } };
const DEAD_LINK = { error: { status: 404, message: 'This link shows no report. It may have been turned off.' } };
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';

interface Owner {
  user: User;
  workspaceId: string;
}
async function newOwner(): Promise<Owner> {
  const user = await createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  return { user, workspaceId: single(await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id))).id };
}
const newClient = async ({ workspaceId }: Owner, name = 'Acme', timeZone = 'UTC') => single(await db().insert(clients).values({ workspaceId, name, timeZone, tasksPerDay: 1, hour: 9, notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning({ id: clients.id })).id;
async function addFind({ workspaceId }: Owner, post: { title?: string | null; url?: string } = {}) {
  const { id } = await newWorkspaceFind(db(), workspaceId);
  if (Object.keys(post).length > 0) await db().update(finds).set(post).where(eq(finds.id, id));
  return id;
}
const markAs = ({ workspaceId }: Owner, findId: string, fields: DoneFields, at: string) => markDone({ db: db(), logger: quiet(), now: new Date(at) }, { workspaceId, findId }, fields);
const mark = (owner: Owner, findId: string, clientId: string | null, at: string) => markAs(owner, findId, { type: 'comment', clientId, ownUrl: null }, at);
const make = (now: string, logger = quiet(), signal = new AbortController().signal) => makeReports(db(), logger, new Date(now), signal);
const reportsOf = async (...clientIds: string[]) => (await db().select().from(clientReports).where(inArray(clientReports.clientId, clientIds)).orderBy(clientReports.month)).map(({ clientId, month }) => [clientId, month]);

type Run = (event: never) => unknown;
async function eventFor(user: User | undefined, params: Record<string, string>, form?: Record<string, string>, address = '/app/clients') {
  const event = await webEvent(app.connection, address, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  Object.assign(event, { params });
  return event;
}
const ask = async (handler: unknown, user: User | undefined, params: Record<string, string>, form?: Record<string, string>): Promise<Outcome> => {
  const event = await eventFor(user, params, form);
  return outcomeOf(() => (handler as Run)(event as never));
};
const open = async (link: string | null) => {
  if (link === null) throw new Error('The report has no link');
  const { pathname, search } = new URL(link, ORIGIN);
  const event = await eventFor(undefined, {}, undefined, `${pathname}${search}`);
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await outcomeOf(() => (loadShared as Run)(event as never)), logs };
};
interface Shown {
  report: Report;
  link: string | null;
}
const shownTo = async (user: User, id: string, month: string) => ((await ask(loadReport, user, { id, month })) as { data: Shown }).data;

describe('making reports', () => {
  it('makes one for each client and month that is over where the client is, once', async () => {
    const owner = await newOwner();
    const [ahead, behind, idle] = [await newClient(owner, 'Ahead', 'Pacific/Auckland'), await newClient(owner, 'Behind', 'Pacific/Honolulu'), await newClient(owner, 'Idle')];
    // Two in one month, one in another, and one for no client.
    for (const at of ['1964-01-10T12:00:00Z', '1964-01-20T12:00:00Z', '1964-02-20T12:00:00Z']) for (const client of [ahead, behind, null]) await mark(owner, await addFind(owner), client, at);
    const all = [ahead, behind, idle];
    // The month ends 12 hours ahead of UTC first.
    await make('1964-01-31T11:59:59Z');
    expect(await reportsOf(...all)).toEqual([]);
    const logs = captureLogs();
    expect(await make('1964-01-31T13:00:00Z', logs.logger)).toBe(1);
    expect(await reportsOf(...all)).toEqual([[ahead, '1964-01-01']]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Client report made', clientId: ahead, month: '1964-01-01' }));
    expect(await make('1964-02-01T12:00:00Z')).toBe(1);
    // A worker that was down makes up for it.
    expect(await make('1964-07-01T12:00:00Z')).toBe(2);
    expect(await make('1964-07-01T12:00:00Z')).toBe(0);
    expect((await reportsOf(...all)).map(row => row.join(' ')).sort()).toEqual([`${ahead} 1964-01-01`, `${ahead} 1964-02-01`, `${behind} 1964-01-01`, `${behind} 1964-02-01`].sort());
  });

  it('makes one for a client in a zone only the app knows by that name, such as Asia/Calcutta', async () => {
    const owner = await newOwner();
    const client = await newClient(owner, 'Acme', 'Asia/Calcutta');
    await mark(owner, await addFind(owner), client, '1963-01-10T12:00:00Z');
    // Its month ends five and a half hours ahead of UTC.
    await make('1963-01-31T18:29:59Z');
    expect(await reportsOf(client)).toEqual([]);
    await make('1963-01-31T18:30:00Z');
    expect(await reportsOf(client)).toEqual([[client, '1963-01-01']]);
  });

  it('goes on to the next client when one fails, and then fails itself', async () => {
    const owner = await newOwner();
    const [broken, fine] = [await newClient(owner, 'Broken', 'Nowhere/Land'), await newClient(owner, 'Fine')];
    for (const client of [fine, broken]) await mark(owner, await addFind(owner), client === broken ? null : client, '1963-03-10T12:00:00Z');
    await db().update(actions).set({ clientId: broken, day: '1963-03-10' }).where(and(eq(actions.workspaceId, owner.workspaceId), isNull(actions.clientId)));
    const logs = captureLogs();
    await expect(make('1963-04-02T12:00:00Z', logs.logger)).rejects.toThrow('Failed to make the reports of a client for 1 of');
    expect(await reportsOf(broken, fine)).toEqual([[fine, '1963-03-01']]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'One item of a job failed; the others go on', item: expect.objectContaining({ clientId: broken }) }));
    await deleteClient(db(), quiet(), { workspaceId: owner.workspaceId, clientId: broken });
  });

  it('stops when the job must', async () => {
    const owner = await newOwner();
    const client = await newClient(owner);
    await mark(owner, await addFind(owner), client, '1963-05-10T12:00:00Z');
    await expect(make('1963-06-02T12:00:00Z', quiet(), AbortSignal.abort(new Error('lease lost')))).rejects.toThrow('lease lost');
    expect(await reportsOf(client)).toEqual([]);
  });

  it('is a job of the worker', async () => {
    const owner = await newOwner();
    const client = await newClient(owner);
    await mark(owner, await addFind(owner), client, '1964-08-10T12:00:00Z');
    const now = new Date('1964-09-01T12:00:00Z');
    const job = { id: randomUUID(), kind: 'client-reports', payload: {}, attempt: 1, maxAttempts: 5, lockedBy: 'reports-test', lockedUntil: now };
    await jobHandlers(db(), { keys: { mode: 'hosted' } } as never, null as never, null)['client-reports']?.({}, { job, logger: quiet(), now, signal: new AbortController().signal });
    expect(await reportsOf(client)).toEqual([[client, '1964-08-01']]);
  });

  it('makes what is in one final: it cannot be changed, undone or added to', async () => {
    const owner = await newOwner();
    const [client, other] = [await newClient(owner), await newClient(owner, 'Best')];
    const [reported, loose, later] = [await addFind(owner), await addFind(owner), await addFind(owner)];
    await mark(owner, reported, client, '1965-01-10T12:00:00Z');
    await mark(owner, loose, null, '1965-01-11T12:00:00Z');
    await mark(owner, later, client, '1965-02-01T12:00:00Z');
    const { find } = ((await ask(loadFind, owner.user, { id: reported })) as { data: { find: { reportedAs: string | null } } }).data;
    expect(find.reportedAs).toBeNull();
    await make('1965-02-01T13:00:00Z');
    expect(await ask(loadFind, owner.user, { id: reported })).toMatchObject({ data: { find: { reportedAs: 'Acme' } } });
    // Renamed since: the report still has the name it was made with.
    await db().update(clients).set({ name: 'Acme Pools' }).where(eq(clients.id, client));
    expect(await ask(loadFind, owner.user, { id: reported })).toMatchObject({ data: { find: { reportedAs: 'Acme' } } });
    expect(await ask(loadFind, owner.user, { id: later })).toMatchObject({ data: { find: { reportedAs: null } } });

    const FINAL = { failure: { status: 409, data: { errors: { form: 'This is in a report that is final, so it stays as it is.' }, values: {} } } };
    const form = (to: string) => ({ type: 'bid', client: to, link: '' });
    for (const to of [client, other, '']) expect(await ask(findActions.done, owner.user, { id: reported }, form(to))).toEqual(FINAL);
    expect(await ask(findActions.undo, owner.user, { id: reported }, {})).toEqual(FINAL);
    expect(await ask(findActions.done, owner.user, { id: loose }, form(client))).toEqual({ failure: { status: 409, data: { errors: { client: 'That client’s report of the month you did this in is final. Pick another client.' }, values: { type: 'bid', link: '' } } } });
    expect((await shownTo(owner.user, client, '1965-01')).report.actions).toMatchObject([{ type: 'comment' }]);
    // The month of another client, or the one after, is still open.
    expect(await ask(findActions.done, owner.user, { id: loose }, form(other))).toEqual({ data: { did: 'done' } });
    expect(await ask(findActions.undo, owner.user, { id: later }, {})).toEqual({ data: { did: 'undo' } });
  });

  it('takes nothing more into a month that is final for its client, also when their zones differ', async () => {
    const owner = await newOwner();
    const [client, ahead, behind] = [await newClient(owner), await newClient(owner, 'Ahead', 'Pacific/Auckland'), await newClient(owner, 'Behind', 'Pacific/Honolulu')];
    for (const [to, at] of [[client, '1962-01-10T12:00:00Z'], [ahead, '1962-02-10T12:00:00Z'], [behind, '1962-01-10T12:00:00Z']] as const) await mark(owner, await addFind(owner), to, at);
    await make('1962-03-02T12:00:00Z');
    const [fresh, moved] = [await addFind(owner), await addFind(owner)];
    expect(await mark(owner, fresh, client, '1962-01-20T12:00:00Z')).toBe('client-final');
    expect(await db().$count(actions, eq(actions.findId, fresh))).toBe(0);
    expect(await db().select({ status: workspaceFinds.status }).from(workspaceFinds).where(eq(workspaceFinds.findId, fresh))).toEqual([{ status: 'new' }]);
    // Still the last day of March for the client it was done for, but the first of April for the one ahead.
    const april = await addFind(owner);
    await mark(owner, april, ahead, '1962-04-10T12:00:00Z');
    await make('1962-05-02T12:00:00Z');
    expect(await mark(owner, moved, null, '1962-03-31T20:00:00Z')).toBe('done');
    expect(await mark(owner, moved, ahead, '1962-06-01T12:00:00Z')).toBe('client-final');
    expect(await mark(owner, moved, behind, '1962-06-01T12:00:00Z')).toBe('done');
  });

  it('keeps the day of what was done when its client moves to another zone', async () => {
    const owner = await newOwner();
    const client = await newClient(owner, 'Acme', 'Pacific/Auckland');
    const [december, january] = [await addFind(owner), await addFind(owner)];
    await mark(owner, december, client, '1961-12-10T12:00:00Z');
    // The first of January there, and still December in Honolulu.
    await mark(owner, january, client, '1961-12-31T16:00:00Z');
    await make('1961-12-31T17:00:00Z');
    await db().update(clients).set({ timeZone: 'Pacific/Honolulu' }).where(eq(clients.id, client));
    expect(await markAs(owner, january, { type: 'comment', clientId: client, ownUrl: 'https://pools.example/bid' }, '1962-01-01T00:00:00Z')).toBe('done');
    expect((await shownTo(owner.user, client, '1962-01')).report.actions).toMatchObject([{ day: '1962-01-01', ownUrl: 'https://pools.example/bid' }]);
  });

  it('is final for a change that waited for it', async () => {
    const owner = await newOwner();
    const client = await newClient(owner);
    const [reported, late] = [await addFind(owner), await addFind(owner)];
    await mark(owner, reported, client, '1961-01-10T12:00:00Z');
    const making = (tx: Queryable) => makeReports(tx, quiet(), new Date('1961-02-01T12:00:00Z'), new AbortController().signal);
    expect(await whileHeld(db(), { first: making, waiter: WAITER, table: workspaces, later: () => undoDone(waiting.db, quiet(), { workspaceId: owner.workspaceId, findId: reported }) })).toBe('final');
    await db().delete(clientReports).where(eq(clientReports.clientId, client));
    expect(await whileHeld(db(), { first: making, waiter: WAITER, table: workspaces, later: () => markDone({ db: waiting.db, logger: quiet(), now: new Date('1961-01-31T23:59:00Z') }, { workspaceId: owner.workspaceId, findId: late }, { type: 'bid', clientId: client, ownUrl: null }) })).toBe('client-final');
    expect((await shownTo(owner.user, client, '1961-01')).report.actions).toHaveLength(1);
  });

  it('takes no find that has no score, which no page shows', async () => {
    const owner = await newOwner();
    const find = await addFind(owner);
    await db().delete(findScores).where(eq(findScores.findId, find));
    expect(await mark(owner, find, await newClient(owner), '1960-05-10T12:00:00Z')).toBe('missing');
    expect(await db().$count(actions, eq(actions.findId, find))).toBe(0);
  });

  it('lets go of what is in it when its client is deleted', async () => {
    const owner = await newOwner();
    const client = await newClient(owner);
    const find = await addFind(owner);
    await mark(owner, find, client, '1960-01-10T12:00:00Z');
    await make('1960-02-02T12:00:00Z');
    await deleteClient(db(), quiet(), { workspaceId: owner.workspaceId, clientId: client });
    expect(await ask(loadFind, owner.user, { id: find })).toMatchObject({ data: { find: { reportedAs: null } } });
    expect(await ask(findActions.undo, owner.user, { id: find }, {})).toEqual({ data: { did: 'undo' } });
  });

  it('waits for a change to what was done, which then is in the report or not', async () => {
    const owner = await newOwner();
    const client = await newClient(owner);
    const [undone, kept] = [await addFind(owner), await addFind(owner)];
    await mark(owner, undone, client, '1966-01-10T12:00:00Z');
    const making = () => makeReports(waiting.db, quiet(), new Date('1966-02-01T12:00:00Z'), new AbortController().signal);
    await whileHeld(db(), { first: tx => undoDone(tx, quiet(), { workspaceId: owner.workspaceId, findId: undone }), waiter: WAITER, table: workspaces, later: making });
    expect(await reportsOf(client)).toEqual([]);
    await mark(owner, kept, client, '1966-01-11T12:00:00Z');
    // A client deleted meanwhile gets none, and stops nobody else's.
    const gone = await newClient(owner, 'Gone');
    await mark(owner, undone, gone, '1966-01-11T12:00:00Z');
    await whileHeld(db(), { first: tx => deleteClient(tx, quiet(), { workspaceId: owner.workspaceId, clientId: gone }), waiter: WAITER, table: workspaces, later: making });
    expect(await reportsOf(client, gone)).toEqual([[client, '1966-01-01']]);
  });
});

describe('a client’s report', () => {
  /** An owner with a client that has a final report of March 1967 and more done in April. */
  async function reported() {
    const owner = await newOwner();
    const client = await newClient(owner);
    const [first, second, april] = [await addFind(owner, { title: 'Need a pool', url: `https://www.reddit.com/r/pools/comments/${randomUUID()}` }), await addFind(owner, { title: null }), await addFind(owner)];
    await markAs(owner, second, { type: 'bid', clientId: client, ownUrl: 'https://pools.example/bid' }, '1967-03-20T12:00:00Z');
    await mark(owner, first, client, '1967-03-02T12:00:00Z');
    await mark(owner, april, client, '1967-04-01T00:00:00Z');
    // The same find, done for a client of another workspace, is not in it.
    const other = await newOwner();
    await db().insert(workspaceFinds).values({ workspaceId: other.workspaceId, findId: first });
    await db().insert(findScores).values({ workspaceId: other.workspaceId, findId: first, type: 'gig', intent: 9, summary: 'Theirs.', scoredAt: new Date() });
    await mark(other, first, await newClient(other, 'Theirs'), '1967-03-03T12:00:00Z');
    await make('1967-04-02T12:00:00Z');
    return { owner, client, other };
  }

  it('lists what was done in its month, in order, and is final once it is made', async () => {
    const { owner, client } = await reported();
    const { report, link } = await shownTo(owner.user, client, '1967-03');
    expect(link).toBeNull();
    expect(report).toMatchObject({ client: 'Acme', month: '1967-03', final: true });
    expect(report.actions).toEqual([
      { id: expect.any(String), sales: true, day: '1967-03-02', type: 'comment', site: 'example.com', community: 'r/pools', title: 'Need a pool', url: expect.stringContaining('reddit.com/r/pools'), ownUrl: null },
      { id: expect.any(String), sales: true, day: '1967-03-20', type: 'bid', site: 'example.com', community: null, title: 'Wants a pool.', url: expect.any(String), ownUrl: 'https://pools.example/bid' }
    ]);
    expect((await shownTo(owner.user, client, '1967-04')).report).toMatchObject({ final: false, actions: [{ day: '1967-04-01' }] });
    expect(await ask(loadClient, owner.user, { id: client })).toMatchObject({ data: { months: [{ month: '1967-04', sales: 1, ordinary: 0, final: false }, { month: '1967-03', sales: 2, ordinary: 0, final: true }] } });
  });

  it('stays as it was made when its client is renamed or a find in it is hidden', async () => {
    const { owner, client } = await reported();
    await ask(reportActions.share, owner.user, { id: client, month: '1967-03' }, {});
    const before = await shownTo(owner.user, client, '1967-03');
    await db().update(clients).set({ name: 'Acme (pays late)' }).where(eq(clients.id, client));
    await db().update(workspaceFinds).set({ status: 'hidden', statusBeforeHidden: 'opened' }).where(eq(workspaceFinds.workspaceId, owner.workspaceId));
    expect(await shownTo(owner.user, client, '1967-03')).toEqual(before);
    expect((await open(before.link)).outcome).toEqual({ data: { report: before.report } });
    // The month that is not final follows the client.
    expect((await shownTo(owner.user, client, '1967-04')).report.client).toBe('Acme (pays late)');
  });

  it('downloads as a spreadsheet and as a PDF with its links', async () => {
    const { owner, client } = await reported();
    const { report } = await shownTo(owner.user, client, '1967-03');
    const [first, second] = report.actions.map(({ url }) => url);
    const get = async (handler: unknown) => (await (handler as Run)((await eventFor(owner.user, { id: client, month: '1967-03' })) as never)) as Response;
    const csv = await get(getCsv);
    expect(Object.fromEntries(csv.headers)).toMatchObject({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="report-1967-03.csv"', 'cache-control': 'no-store' });
    expect(Buffer.from(await csv.arrayBuffer()).toString()).toBe(
      '\uFEFF"Date","Kind","Action","Platform","Community","Post","Post link","Own link"\r\n' +
        `"1967-03-02","Sales","Comment","example.com","r/pools","Need a pool","${first}",""\r\n` +
        `"1967-03-20","Sales","Bid","example.com","","Wants a pool.","${second}","https://pools.example/bid"\r\n`
    );
    const pdf = await get(getPdf);
    expect(Object.fromEntries(pdf.headers)).toMatchObject({ 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="report-1967-03.pdf"' });
    const bytes = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    expect(bytes.startsWith('%PDF-')).toBe(true);
    for (const link of [...report.actions.map(({ url }) => url), 'https://pools.example/bid']) expect(bytes).toContain(`(${link})`);
  });

  describe('with ordinary interactions', () => {
    const REDDIT = 'https://www.reddit.com/r/pools/comments/';
    /** An owner whose client had a sales reply and two ordinary interactions in r/pools and one on X in May 1967, and an owner's own ordinary one for no client. */
    async function mixed() {
      const owner = await newOwner();
      const client = await newClient(owner);
      const { workspaceId } = owner;
      const [pools, spas, onX] = [await joinAt(db(), workspaceId), await joinAt(db(), workspaceId, 'https://www.reddit.com/r/spas'), await joinAt(db(), workspaceId, 'https://x.com/ana/status/1')];
      const sale = await addFind(owner, { title: 'Need a pool', url: `${REDDIT}${randomUUID()}` });
      await db().update(workspaceFinds).set({ communityId: pools }).where(eq(workspaceFinds.findId, sale));
      // Another workspace has the find too, in a community of its own.
      const other = await newOwner();
      await db().insert(workspaceFinds).values({ workspaceId: other.workspaceId, findId: sale, communityId: await joinAt(db(), other.workspaceId) });
      const [green, tiles, elsewhere] = [await addPost(db(), { workspaceId, communityId: pools }, 'green', { title: 'Green water' }), await addPost(db(), { workspaceId, communityId: spas }, 'tiles', { title: null, summary: 'Asks about tiles.', url: 'https://www.reddit.com/r/spas/comments/tiles' }), await addPost(db(), { workspaceId, communityId: onX }, 'x', { title: 'On X', url: 'https://x.com/ana/status/2' })];
      const answer = (postId: string, day: number, clientId: string | null = client, ownUrl: string | null = null) => markDone({ db: db(), logger: quiet(), now: new Date(Date.UTC(1967, 4, day, 12)) }, { workspaceId, postId }, { type: 'comment', clientId, ownUrl });
      await answer(green, 1, client, `${REDDIT}green/mine`);
      await answer(tiles, 3);
      await answer(elsewhere, 4);
      await answer(await addPost(db(), { workspaceId, communityId: pools }, 'own'), 5, null);
      await mark(owner, sale, client, '1967-05-02T12:00:00Z');
      return { owner, client, pools, spas, green };
    }
    const MAY = '1967-05';

    it('lists them beside the sales actions with their links, and what was done on each platform against its goal', async () => {
      const { owner, client } = await mixed();
      const { report } = await shownTo(owner.user, client, MAY);
      expect(report.actions.map(({ sales, day, site, community, title, url, ownUrl }) => ({ sales, day, site, community, title, url, ownUrl }))).toEqual([
        { sales: false, day: '1967-05-01', site: 'reddit', community: 'r/pools', title: 'Green water', url: `${REDDIT}green`, ownUrl: `${REDDIT}green/mine` },
        { sales: true, day: '1967-05-02', site: 'example.com', community: 'r/pools', title: 'Need a pool', url: expect.stringContaining(REDDIT), ownUrl: null },
        { sales: false, day: '1967-05-03', site: 'reddit', community: 'r/spas', title: 'Asks about tiles.', url: 'https://www.reddit.com/r/spas/comments/tiles', ownUrl: null },
        { sales: false, day: '1967-05-04', site: 'x', community: null, title: 'On X', url: 'https://x.com/ana/status/2', ownUrl: null }
      ]);
      expect(report.platforms).toEqual([{ key: 'reddit.com/r/pools', name: 'r/pools', sales: 1, ordinary: 1, ratio: 9 }, { key: 'reddit.com/r/spas', name: 'r/spas', sales: 0, ordinary: 1, ratio: 9 }, { key: 'x.com', name: 'X', sales: 0, ordinary: 1, ratio: 5 }]);
      expect(await ask(loadClient, owner.user, { id: client })).toMatchObject({ data: { months: [{ month: MAY, sales: 1, ordinary: 3, final: false }] } });
    });

    it('keeps the goals it was made with, and shows none for a report from before they were kept', async () => {
      const { owner, client, pools, spas } = await mixed();
      const ratios = async () => (await shownTo(owner.user, client, MAY)).report.platforms.map(({ ratio }) => ratio);
      await setRatio(db(), quiet(), { workspaceId: owner.workspaceId, platform: 'reddit.com/r/pools', ratio: 4 });
      expect(await ratios()).toEqual([4, 9, 5]);
      await make('1967-06-02T12:00:00Z');
      await setRatio(db(), quiet(), { workspaceId: owner.workspaceId, platform: 'reddit.com/r/pools', ratio: 20 });
      expect(await ratios()).toEqual([4, 9, 5]);
      await ask(reportActions.share, owner.user, { id: client, month: MAY }, {});
      const { report, link } = await shownTo(owner.user, client, MAY);
      const shared = async () => (link === null ? 'not shared' : (await open(link)).outcome);
      expect(await shared()).toEqual({ data: { report } });
      // One from when each community had its own.
      await db().update(clientReports).set({ ratios: { [pools]: 3, [spas]: 7 } }).where(eq(clientReports.clientId, client));
      expect(await ratios()).toEqual([3, 7, null]);
      await db().update(clientReports).set({ ratios: null }).where(eq(clientReports.clientId, client));
      expect(await ratios()).toEqual([null, null, null]);
      expect(await shared()).toMatchObject({ data: { report: { platforms: [{ ratio: null }, { ratio: null }, { ratio: null }] } } });
    });

    it('adds up what was done in all communities of a platform, against the highest number kept for one, also where nothing was done that month', async () => {
      const owner = await newOwner();
      const client = await newClient(owner);
      const { workspaceId } = owner;
      const [group, second, quietOne] = [await joinAt(db(), workspaceId, 'https://www.linkedin.com/groups/1'), await joinAt(db(), workspaceId, 'https://www.linkedin.com/groups/2'), await joinAt(db(), workspaceId, 'https://www.linkedin.com/groups/3')];
      for (const communityId of [group, second, second]) {
        await markDone({ db: db(), logger: quiet(), now: new Date('1967-05-10T12:00:00Z') }, { workspaceId, postId: await addPost(db(), { workspaceId, communityId }, randomUUID()) }, { type: 'comment', clientId: client, ownUrl: null });
      }
      for (const communityId of [group, second]) {
        const sale = await addFind(owner);
        await db().update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.findId, sale));
        await mark(owner, sale, client, '1967-05-11T12:00:00Z');
      }
      await make('1967-06-02T12:00:00Z');
      for (const [ratios, ratio] of [[{ [group]: 3, [quietOne]: 11 }, 11], [{ [group]: 7, [quietOne]: 2 }, 7]] as const) {
        await db().update(clientReports).set({ ratios }).where(eq(clientReports.clientId, client));
        expect((await shownTo(owner.user, client, MAY)).report.platforms).toEqual([{ key: 'linkedin.com', name: 'LinkedIn', sales: 2, ordinary: 3, ratio }]);
      }
    });

    it('is final for them too', async () => {
      const { owner, client, green, pools } = await mixed();
      await make('1967-06-02T12:00:00Z');
      expect(await undoDone(db(), quiet(), { workspaceId: owner.workspaceId, postId: green })).toBe('final');
      expect(await markDone({ db: db(), logger: quiet(), now: new Date('1967-05-31T12:00:00Z') }, { workspaceId: owner.workspaceId, postId: await addPost(db(), { workspaceId: owner.workspaceId, communityId: pools }, 'late') }, { type: 'comment', clientId: client, ownUrl: null })).toBe('client-final');
      expect(await db().$count(communityPosts, eq(communityPosts.workspaceId, owner.workspaceId))).toBe(5);
    });

    it('leaves the platforms out of a month with sales actions alone', async () => {
      const owner = await newOwner();
      const client = await newClient(owner);
      const sale = await addFind(owner);
      await db().update(workspaceFinds).set({ communityId: await joinAt(db(), owner.workspaceId) }).where(eq(workspaceFinds.findId, sale));
      await mark(owner, sale, client, '1967-05-02T12:00:00Z');
      expect((await shownTo(owner.user, client, MAY)).report).toMatchObject({ actions: [{ sales: true }], platforms: [] });
    });

    it.each([
      ['https://www.pools.example/@ana/2', 'mastodon', 'mastodon'],
      ['https://bsky.app/profile/ana/post/2', 'bluesky', 'bluesky'],
      ['https://news.ycombinator.com/item?id=2', 'hackernews', 'hackernews'],
      ['https://www.quora.com/a-question', 'web', 'forums'],
      ['https://www.instagram.com/p/2/', 'web', 'instagram'],
      // Finds have no name for this one.
      ['https://www.linkedin.com/groups/9/2', 'web', 'linkedin.com']
    ])('calls the site of an ordinary post as finds from there do: %s found as %s is on %s', async (url, foundAs, site) => {
      const owner = await newOwner();
      const client = await newClient(owner);
      const community = { workspaceId: owner.workspaceId, communityId: await joinAt(db(), owner.workspaceId, url, foundAs) };
      await markDone({ db: db(), logger: quiet(), now: new Date('1967-05-10T12:00:00Z') }, { workspaceId: owner.workspaceId, postId: await addPost(db(), community, 'm', { url }) }, { type: 'reply', clientId: client, ownUrl: null });
      // A month of ordinary interactions alone gets its final report too.
      await make('1967-06-02T12:00:00Z');
      expect((await shownTo(owner.user, client, MAY)).report).toMatchObject({ final: true, actions: [{ sales: false, site }], platforms: [{ sales: 0, ordinary: 1, ratio: 5 }] });
    });
  });

  it('is shared by a link that shows it and nothing else, until the link is turned off for good', async () => {
    const { owner, client } = await reported();
    const params = { id: client, month: '1967-03' };
    expect(await ask(reportActions.share, owner.user, params, {})).toEqual({ data: { shared: true } });
    const { report, link } = await shownTo(owner.user, client, '1967-03');
    // Asked for again, as from a second tab, it stays the same.
    await ask(reportActions.share, owner.user, params, {});
    expect((await shownTo(owner.user, client, '1967-03')).link).toBe(link);
    const { outcome, logs } = await open(link);
    expect(outcome).toEqual({ data: { report } });
    expect(logs.raw()).not.toContain(new URL(String(link)).searchParams.get('token'));
    expect(await ask(reportActions.unshare, owner.user, params, {})).toEqual({ data: { shared: false } });
    expect((await open(link)).outcome).toEqual(DEAD_LINK);
    await ask(reportActions.share, owner.user, params, {});
    expect((await shownTo(owner.user, client, '1967-03')).link).not.toBe(link);
    expect((await open(link)).outcome).toEqual(DEAD_LINK);
    const next = (await shownTo(owner.user, client, '1967-03')).link;
    await deleteClient(db(), quiet(), { workspaceId: owner.workspaceId, clientId: client });
    expect((await open(next)).outcome).toEqual(DEAD_LINK);
  });

  it.each([['/reports', 'the key is not one'], ['/reports?token=', 'the key is not one'], ['/reports?token=nonsense', 'the key is not one'], [`/reports?token=${randomUUID()}`, 'no report has the key']])('is not shown at %s, and logs why without the key', async (address, why) => {
    const { outcome, logs } = await open(address);
    expect(outcome).toEqual(DEAD_LINK);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Shared report not shown', why }));
    const key = new URL(address, ORIGIN).searchParams.get('token');
    if (key) expect(logs.raw()).not.toContain(key);
  });

  it.each([['1967-05', 'the client is not there, or nothing was done for it that month'], ['1967-13', 'the address names no month']])('logs why there is none of %s', async (month, why) => {
    const { owner, client } = await reported();
    const event = await eventFor(owner.user, { id: client, month });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await outcomeOf(() => (loadReport as Run)(event as never))).toEqual(NOT_FOUND);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Report not shown', month, why }));
  });

  it('is a 404 for another workspace, a month with nothing done and one that is none, and refused to a member and signed out', async () => {
    const { owner, client, other } = await reported();
    const member = await newOwner();
    await db().update(memberships).set({ workspaceId: owner.workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    const own = { id: client, month: '1967-03' };
    for (const handler of [loadReport, getCsv, getPdf]) {
      expect(await ask(handler, other.user, own)).toEqual(NOT_FOUND);
      for (const params of [{ ...own, month: '1967-05' }, { ...own, month: '1967-13' }, { ...own, month: '0000-01' }, { ...own, id: 'first' }]) expect(await ask(handler, owner.user, params)).toEqual(NOT_FOUND);
      expect(await ask(handler, member.user, own)).toEqual(NOT_OWNER);
      await expect(ask(handler, undefined, own)).rejects.toThrow(SIGNED_OUT);
    }
    for (const action of [reportActions.share, reportActions.unshare]) {
      expect(await ask(action, other.user, own, {})).toEqual(NO_REPORT);
      // Not final yet.
      expect(await ask(action, owner.user, { ...own, month: '1967-04' }, {})).toEqual(NO_REPORT);
      expect(await ask(action, owner.user, { ...own, month: 'march' }, {})).toEqual(NOT_FOUND);
      expect(await ask(action, member.user, own, {})).toEqual(NOT_OWNER);
      await expect(ask(action, undefined, own, {})).rejects.toThrow(SIGNED_OUT);
    }
    expect((await shownTo(owner.user, client, '1967-03')).link).toBeNull();
  });
});

describe('reportPdf', () => {
  const done = { id: '', sales: true, day: '2027-01-02', type: 'bid', site: 'example.com', community: 'r/pools', title: 'Preciso de orçamento', url: 'https://example.com/1', ownUrl: 'https://pools.example/orçamento' } as const;
  const file = (report: Partial<Report>) => reportPdf(quiet(), { client: 'Бассейны', month: '2027-01', final: true, platforms: [], actions: [done], ...report });
  const textOf = async (pdf: Uint8Array) => (await extractText(await getDocumentProxy(pdf), { mergePages: true })).text;

  it('says what was done, for whom and when, in any of its alphabets', async () => {
    const text = await textOf(await file({ actions: [done, { ...done, day: '2027-01-31', type: 'comment', community: null, title: 'Second', ownUrl: null }] }));
    expect(text.replace(/\s+/g, ' ').trim()).toBe('Бассейны, January 2027 2 sales actions Preciso de orçamento Jan 2 · Bid · example.com · r/pools See the bid Second Jan 31 · Comment · example.com');
  });

  it('sets sales actions apart from ordinary interactions, and says what was done on each platform', async () => {
    const platforms = [{ key: 'a', name: 'Reddit', sales: 1, ordinary: 1, ratio: 9 }, { key: 'b', name: 'X', sales: 0, ordinary: 2, ratio: null }];
    const text = await textOf(await file({ platforms, actions: [{ ...done, id: '1', sales: false, type: 'comment', title: 'First', ownUrl: null }, { ...done, title: 'Second', ownUrl: null }] }));
    expect(text.replace(/\s+/g, ' ').trim()).toBe('Бассейны, January 2027 1 sales action and 1 ordinary interaction Reddit: 1 ordinary interaction, 1 sales action. Goal: 9 to 1 X: 2 ordinary interactions, 0 sales actions 1 sales action Second Jan 2 · Bid · example.com · r/pools 1 ordinary interaction First Jan 2 · Comment · example.com · r/pools');
  });

  it('says when its month is not over', async () => {
    expect(await textOf(await file({ final: false }))).toContain('1 sales action so far');
  });

  it('writes a link with accents as readers open it', async () => {
    expect(Buffer.from(await file({})).toString('latin1')).toContain('(https://pools.example/or%C3%A7amento)');
  });
});

describe('what was done, in words', () => {
  it.each([
    [{ sales: 0, ordinary: 0 }, '0 sales actions'],
    [{ sales: 1, ordinary: 0 }, '1 sales action'],
    [{ sales: 0, ordinary: 1 }, '1 ordinary interaction'],
    [{ sales: 2, ordinary: 1_200 }, '2 sales actions and 1,200 ordinary interactions']
  ])('of %o is %s', (done, text) => {
    expect(doneText(done)).toBe(text);
  });
});

describe('days and months', () => {
  // A thread, as the mutation tests use, keeps the zone it began in; a process of its own, as in the normal run, takes the new one.
  const home = process.env.TZ;
  afterEach(() => {
    if (home === undefined) delete process.env.TZ;
    else process.env.TZ = home;
  });

  it.each(['America/Los_Angeles', 'Pacific/Auckland'])('read the same in %s', zone => {
    process.env.TZ = zone;
    expect(monthText('2026-12')).toBe('December 2026');
    expect(actionFacts({ id: '', sales: true, day: '2026-12-01', type: 'bid', site: 'reddit.com', community: 'r/pools', title: '', url: '', ownUrl: null })).toBe('Dec 1 · Bid · reddit.com · r/pools');
  });
});

describe('reportCsv', () => {
  /** Reads a file of quoted cells back, as spreadsheets do. */
  const read = (csv: string) => {
    const [rows, cell]: [string[][], string[]] = [[[]], []];
    // Split at its quotes, it is in turn what is between cells and what is in one. Nothing between two parts is a quote in a cell.
    csv.slice(1).split('"').slice(1).forEach((part, at) => {
      if (at % 2 === 0) cell.push(part);
      else if (part === '') cell.push('"');
      else {
        rows.at(-1)?.push(cell.splice(0).join(''));
        if (part !== ',') rows.push([]);
      }
    });
    return rows.slice(0, -1);
  };

  it('keeps every title whole and never as a formula', async () => {
    const text = fc.oneof(fc.string({ unit: 'binary' }), fc.string({ unit: fc.constantFrom('"', ',', '\r', '\n', '=', '@', '-', '+', '\t', '＝', '＋', '－', '＠', 'a') }));
    await fc.assert(fc.property(fc.array(text, { minLength: 1, maxLength: 5 }), titles => {
      const csv = reportCsv({ client: 'Acme', month: '2027-01', final: true, platforms: [], actions: titles.map(title => ({ id: '', sales: true, day: '2027-01-02', type: 'comment', site: 'reddit', community: null, title, url: 'https://a.example', ownUrl: null })) });
      const [head, ...rows] = read(csv);
      expect(head).toHaveLength(8);
      expect(rows).toHaveLength(titles.length);
      titles.forEach((title, at) => {
        const row = rows.at(at);
        expect(row).toHaveLength(8);
        const runs = ['=', '+', '-', '@', '\t', '\r', '\n', '＝', '＋', '－', '＠'].some(first => title.startsWith(first));
        expect(row?.at(5)).toBe(runs ? `'${title}` : title);
      });
    }));
  });
});

describe('the kind of each row of reportCsv', () => {
  it('is sales or ordinary', () => {
    const action = { id: '', day: '2027-01-02', type: 'comment', site: 'reddit', community: null, title: 'Pool', url: 'https://a.example', ownUrl: null } as const;
    const rows = reportCsv({ client: 'Acme', month: '2027-01', final: true, platforms: [], actions: [{ ...action, sales: false }, { ...action, sales: true }] }).split('\r\n');
    expect(rows.slice(1, 3).map(row => row.split(',')[1])).toEqual(['"Ordinary"', '"Sales"']);
  });
});

describe('groupOf', () => {
  it.each([
    ['https://www.reddit.com/r/pools/comments/1/x', 'r/pools'],
    ['https://reddit.com/r/pools', 'r/pools'],
    ['https://www.facebook.com/groups/123/posts/4', 'Facebook group 123'],
    ['https://www.linkedin.com/groups/9/', 'LinkedIn group 9'],
    ['https://www.reddit.com/user/pools', null],
    ['https://www.reddit.com/r/', null],
    ['https://notreddit.com/r/pools', null],
    ['https://www.facebook.com/r/pools', null],
    ['https://news.ycombinator.com/item?id=1', null]
  ])('of %s is %s', (url, group) => {
    expect(groupOf(url)).toBe(group);
  });

  const name = fc.stringMatching(/^\w{1,30}$/);
  it('is the group a post is in on its site, whatever comes after it, and never one on a site that only ends like it', async () => {
    const groups = fc.constantFrom({ site: 'reddit.com', path: 'r', shown: 'r/' }, { site: 'facebook.com', path: 'groups', shown: 'Facebook group ' }, { site: 'linkedin.com', path: 'groups', shown: 'LinkedIn group ' });
    await fc.assert(fc.property(groups, fc.constantFrom('', '', 'u_', 'U_'), name, fc.constantFrom('', 'www.', 'old.'), fc.webPath(), name, ({ site, path, shown }, start, end, prefix, rest, other) => {
      const group = `${start}${end}`;
      const lower = group.toLowerCase();
      // One that starts with u_ is a user's own page on Reddit.
      expect(groupOf(`https://${prefix}${site}/${path}/${group}${rest}`)).toBe(lower.startsWith('u_') ? null : `${shown}${lower}`);
      expect(groupOf(`https://${other.replaceAll('_', '')}x${site}/${path}/${group}${rest}`)).toBeNull();
    }));
  });
});
