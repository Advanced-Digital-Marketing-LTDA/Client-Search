import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, expect, it } from 'vitest';
import { deleteClient, saveClient } from './clients.js';
import { clients, searches } from './db/schema.js';
import { newOwner } from './testing/alerts.js';
import { appConnection } from './testing/database.js';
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
