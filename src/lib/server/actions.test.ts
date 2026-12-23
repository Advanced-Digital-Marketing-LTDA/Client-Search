import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { markDone } from './actions.js';
import type { Queryable } from './db/client.js';
import { actions, clients, workspaceFinds, workspaces } from './db/schema.js';
import { newOwner } from './testing/alerts.js';
import { appConnection } from './testing/database.js';
import { newFind } from './testing/finds.js';
import { whileHeld } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';

const WAITER = 'clientsearch-actions-waiter';
const { db, pool } = appConnection();
const waiting = appConnection(WAITER);
afterAll(() => Promise.all([pool.end(), waiting.pool.end()]));

const quiet = () => captureLogs().logger;
const at = new Date('2027-01-05T12:00:00.000Z');
const comment = { type: 'comment', clientId: null, ownUrl: null } as const;

/** A workspace with a client and one unsaved find. */
async function newWork() {
  const { workspaceId } = await newOwner(db);
  const [client] = await db.insert(clients).values({ workspaceId, name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning({ id: clients.id });
  const find = await newFind(db);
  await db.insert(workspaceFinds).values({ workspaceId, findId: find.id });
  return { workspaceId, clientId: client!.id, findId: find.id };
}
const actionsOf = (workspaceId: string) => db.select({ type: actions.type, clientId: actions.clientId, doneAt: actions.doneAt }).from(actions).where(eq(actions.workspaceId, workspaceId));

describe('marking a find done while something else changes', () => {
  it('says the client is gone when it is deleted at that moment', async () => {
    const { workspaceId, clientId, findId } = await newWork();
    expect(await whileHeld(db, WAITER, tx => tx.delete(clients).where(eq(clients.id, clientId)), clients, () => markDone(waiting.db, quiet(), workspaceId, { findId }, { ...comment, clientId }, at))).toBe('no-client');
    expect(await actionsOf(workspaceId)).toEqual([]);
  });

  it('keeps when it was first done when it is marked twice at once', async () => {
    const { workspaceId, findId } = await newWork();
    const later = new Date(at.getTime() + 1_000);
    expect(await whileHeld(db, WAITER, tx => markDone(tx, quiet(), workspaceId, { findId }, comment, at), workspaceFinds, () => markDone(waiting.db, quiet(), workspaceId, { findId }, { ...comment, type: 'bid' }, later))).toBe('done');
    expect(await actionsOf(workspaceId)).toEqual([{ type: 'bid', clientId: null, doneAt: at }]);
  });

  it('waits for the deletion of the account rather than deadlock with it', async () => {
    const { workspaceId, clientId, findId } = await newWork();
    const deleting = (tx: Queryable) => tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
    expect(await whileHeld(db, WAITER, deleting, workspaces, () => markDone(waiting.db, quiet(), workspaceId, { findId }, { ...comment, clientId }, at), async tx => {
      await tx.select().from(clients).where(eq(clients.id, clientId)).for('update', { noWait: true });
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    })).toBe('no-client');
  });
});
