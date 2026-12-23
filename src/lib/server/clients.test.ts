import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { deleteClient, saveClient } from './clients.js';
import { actions, clientDays, clients, clientTasks, MOST_TASKS, notifications, searches, workspaceFinds } from './db/schema.js';
import { newOwner } from './testing/alerts.js';
import { appConnection } from './testing/database.js';
import { newFind } from './testing/finds.js';
import { sessionsWaitingForLock } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
const changing = appConnection('clientsearch-client-change');
afterAll(() => Promise.all([pool.end(), changing.pool.end()]));

it.each(['deleting', 'saving'])('%s a client locks its searches in one order, however they are stored', async change => {
  const { workspaceId } = await newOwner(db);
  const [client] = await db.insert(clients).values({ workspaceId, name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning();
  const [first, second] = [randomUUID(), randomUUID()].sort() as [string, string];
  for (const id of [second, first]) await db.insert(searches).values({ id, workspaceId, clientId: client!.id, name: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: new Date() });
  let changed!: Promise<unknown>;
  await db.transaction(async tx => {
    await tx.select().from(searches).where(eq(searches.id, first)).for('update');
    const { logger } = captureLogs();
    const own = { workspaceId, clientId: client!.id };
    changed = change === 'deleting' ? deleteClient(changing.db, logger, own) : saveClient({ db: changing.db, logger, now: new Date('2459-01-01T00:00:00.000Z') }, own, { name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, searchIds: [second, first], hadIds: [second, first] });
    await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-client-change', searches), { timeout: 4000 }).toBe(1);
    await tx.select().from(searches).where(eq(searches.id, second)).for('update', { noWait: true });
  });
  expect(await changed).toBe(change === 'deleting' ? true : client!.id);
  expect(await db.$count(searches, eq(searches.workspaceId, workspaceId))).toBe(2);
});

describe('the database', () => {
  const far = new Date('2460-01-01T00:00:00.000Z');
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
});
