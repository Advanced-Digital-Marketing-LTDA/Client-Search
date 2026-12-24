import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { deleteClient, saveClient, type OwnClient } from './clients.js';
import { single } from './db/rows.js';
import { actions, clientDays, clients, clientTasks, communities, MOST_TASKS, notifications, searches, workspaceFinds, workspaces } from './db/schema.js';
import { newOwner } from './testing/alerts.js';
import { appConnection } from './testing/database.js';
import { newFind } from './testing/finds.js';
import { whileHeld } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
const WAITER = 'clientsearch-client-change';
const changing = appConnection(WAITER);
afterAll(() => Promise.all([pool.end(), changing.pool.end()]));

const far = new Date('2460-01-01T00:00:00.000Z');
/** Starts a change of a client that picks these searches, on a pool whose waits can be told apart. */
const startChange = (change: string, own: OwnClient, searchIds: string[]) => {
  const { logger } = captureLogs();
  if (change === 'deleting') return deleteClient(changing.db, logger, own);
  return saveClient({ db: changing.db, logger, now: new Date('2459-01-01T00:00:00.000Z') }, own, { name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, searchIds, hadIds: searchIds });
};
const addClient = async (workspaceId: string) => single(await db.insert(clients).values({ workspaceId, name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: far }).returning({ id: clients.id })).id;

it.each(['deleting', 'saving'])('%s a client locks its searches in one order, however they are stored', async change => {
  const { workspaceId } = await newOwner(db);
  const clientId = await addClient(workspaceId);
  const [first, second] = [randomUUID(), randomUUID()].sort() as [string, string];
  for (const id of [second, first]) await db.insert(searches).values({ id, workspaceId, clientId, name: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: new Date() });
  const changed = await whileHeld<unknown>(db, {
    first: tx => tx.select().from(searches).where(eq(searches.id, first)).for('update'),
    waiter: WAITER,
    table: searches,
    later: () => startChange(change, { workspaceId, clientId }, [second, first]),
    then: tx => tx.select().from(searches).where(eq(searches.id, second)).for('update', { noWait: true })
  });
  expect(changed).toBe(change === 'deleting' ? true : clientId);
  expect(await db.$count(searches, eq(searches.workspaceId, workspaceId))).toBe(2);
});

it.each(['deleting', 'saving'])('%s a client waits for the deletion of the account rather than deadlock with it', async change => {
  const { workspaceId } = await newOwner(db);
  const clientId = await addClient(workspaceId);
  const changed = await whileHeld<unknown>(db, {
    first: tx => tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).for('update'),
    waiter: WAITER,
    table: workspaces,
    later: () => startChange(change, { workspaceId, clientId }, []),
    then: async tx => {
      await tx.select().from(clients).where(eq(clients.id, clientId)).for('update', { noWait: true });
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    }
  });
  expect(changed).toBe(change === 'deleting' ? false : null);
});

describe('the database', () => {
  const client = { name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: far };
  const search = { name: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: far } as const;
  const refusal = (constraint: string) => ({ cause: { constraint } });

  it('refuses a client with too many or too few tasks a day, or an hour no clock shows', async () => {
    const { workspaceId } = await newOwner(db);
    const add = (fields: Partial<typeof clients.$inferInsert>) => db.insert(clients).values({ ...client, workspaceId, ...fields });
    for (const tasksPerDay of [0, MOST_TASKS + 1]) await expect(add({ tasksPerDay })).rejects.toMatchObject(refusal('clients_tasks_per_day'));
    for (const hour of [-1, 24]) await expect(add({ hour })).rejects.toMatchObject(refusal('clients_hour'));
    await add({ tasksPerDay: MOST_TASKS, hour: 0 });
    await add({ tasksPerDay: 1, hour: 23 });
  });

  it('refuses a client’s search with alerts of its own, and a message of both a search and a client', async () => {
    const { workspaceId } = await newOwner(db);
    const [{ id: clientId }] = (await db.insert(clients).values({ ...client, workspaceId }).returning({ id: clients.id })) as [{ id: string }];
    const own = { ...search, phrases: [...search.phrases], exclusions: [], routes: [], workspaceId, clientId };
    await expect(db.insert(searches).values({ ...own, notifySince: far })).rejects.toMatchObject(refusal('searches_client_alerts'));
    await expect(db.insert(searches).values({ ...own, emailFrequency: '1h', emailSince: far, emailNextAt: far })).rejects.toMatchObject(refusal('searches_client_alerts'));
    const [{ id: searchId }] = (await db.insert(searches).values(own).returning({ id: searches.id })) as [{ id: string }];
    await expect(db.insert(notifications).values({ workspaceId, channel: 'email', searchId, clientId })).rejects.toMatchObject(refusal('notifications_one_teller'));
  });

  it('refuses a day with more tasks than were wanted, and a task of no day or of a find its workspace does not have', async () => {
    const { workspaceId } = await newOwner(db);
    const [{ id: clientId }] = (await db.insert(clients).values({ ...client, workspaceId }).returning({ id: clients.id })) as [{ id: string }];
    for (const [wanted, picked] of [[0, 0], [1, 2], [1, -1]] as const) await expect(db.insert(clientDays).values({ clientId, day: '2459-01-01', wanted, picked })).rejects.toMatchObject(refusal('client_days_counts'));
    await db.insert(clientDays).values({ clientId, day: '2459-01-01', wanted: 2, picked: 1 });
    const { id: findId } = await newFind(db);
    await expect(db.insert(clientTasks).values({ workspaceId, findId, clientId, day: '2459-01-01' })).rejects.toMatchObject(refusal('client_tasks_workspace_find_fk'));
    await db.insert(workspaceFinds).values({ workspaceId, findId });
    await expect(db.insert(clientTasks).values({ workspaceId, findId, clientId, day: '2459-01-02' })).rejects.toMatchObject(refusal('client_tasks_client_day_fk'));
    await db.insert(clientTasks).values({ workspaceId, findId, clientId, day: '2459-01-01' });
  });

  it('refuses another workspace’s client for a search, a message, a task and what was done, and lets go of a deleted one without losing them', async () => {
    const [mine, theirs] = [await newOwner(db), await newOwner(db)];
    const [{ id: own }, { id: foreign }] = (await db.insert(clients).values([mine, theirs].map(({ workspaceId }) => ({ ...client, workspaceId }))).returning({ id: clients.id })) as [{ id: string }, { id: string }];
    const { workspaceId } = mine;
    const { id: findId } = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId });
    for (const clientId of [own, foreign]) await db.insert(clientDays).values({ clientId, day: '2459-01-01', wanted: 1, picked: 1 });
    const adding = [
      ['searches_client_fk', (clientId: string) => db.insert(searches).values({ ...search, phrases: [...search.phrases], exclusions: [], routes: [], workspaceId, clientId })],
      ['notifications_client_fk', (clientId: string) => db.insert(notifications).values({ workspaceId, channel: 'email', clientId })],
      ['client_tasks_client_fk', (clientId: string) => db.insert(clientTasks).values({ workspaceId, findId, clientId, day: '2459-01-01' })],
      ['actions_client_fk', (clientId: string) => db.insert(actions).values({ workspaceId, findId, type: 'bid', clientId, doneAt: far, day: '2459-01-01' })]
    ] as const;
    for (const [constraint, add] of adding) {
      await expect(add(foreign)).rejects.toMatchObject(refusal(constraint));
      await add(own);
    }
    await db.delete(clients).where(eq(clients.id, own));
    for (const table of [searches, notifications, actions]) expect(await db.select({ workspaceId: table.workspaceId, clientId: table.clientId }).from(table).where(eq(table.workspaceId, workspaceId))).toEqual([{ workspaceId, clientId: null }]);
    expect(await db.$count(clientTasks, eq(clientTasks.workspaceId, workspaceId))).toBe(0);
  });

  it('refuses another workspace’s community for a find, and lets go of a deleted one without losing the find', async () => {
    const [mine, theirs] = [await newOwner(db), await newOwner(db)];
    const { workspaceId } = mine;
    const join = async (of: string) => single(await db.insert(communities).values({ workspaceId: of, key: 'x.com', ratio: 5 }).returning({ id: communities.id })).id;
    const own = await join(workspaceId);
    const { id: findId } = await newFind(db);
    const add = (communityId: string) => db.insert(workspaceFinds).values({ workspaceId, findId, communityId });
    await expect(add(await join(theirs.workspaceId))).rejects.toMatchObject(refusal('workspace_finds_community_fk'));
    await add(own);
    await db.delete(communities).where(eq(communities.id, own));
    expect(await db.select({ findId: workspaceFinds.findId, communityId: workspaceFinds.communityId }).from(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId))).toEqual([{ findId, communityId: null }]);
  });
});
