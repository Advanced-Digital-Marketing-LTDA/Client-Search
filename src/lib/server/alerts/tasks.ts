import { and, asc, desc, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { clientDays, clients, clientTasks, findScores, notificationFinds, searches, workspaceFinds, workspaces } from '../db/schema.js';
import { ordinaryNeeded } from '../communities.js';
import { ofScore, goodEnough } from '../finds.js';
import { queueTaskPosts } from '../ordinary.js';
import { DAY_MS } from '../search/window.js';
import { EMAILS, NOTHING, type Queued } from './email.js';
import { devicesOf, queueTaskPush } from './push.js';
import { dayAt, nextEmailAt } from './schedule.js';
import { queueMessage } from './send.js';
import { chatOfWorkspace, queueTaskTelegram } from './telegram.js';

/** How many days a find can still become a sales task after a search brought it: older posts have often found someone. */
export const FRESH_DAYS = 7;

/** The first time after `now` that a client's tasks of a day are picked and told of. */
export const nextTasksAt = (now: Date, { hour, timeZone }: { hour: number; timeZone: string }) => nextEmailAt(now, { frequency: '1d', hour, timeZone });

/** Whether a client had its tasks of this day or of a later one, as when its time zone was moved west since. */
const hadDay = async (db: Queryable, clientId: string, day: string) => (await db.$count(clientDays, and(eq(clientDays.clientId, clientId), gte(clientDays.day, day)))) > 0;

/** The first time after `now`, by a client's new hour, of a day after the last whose tasks it got. */
export async function nextDayAt(db: Queryable, clientId: string, now: Date, clock: { hour: number; timeZone: string }): Promise<Date> {
  let next = nextTasksAt(now, clock);
  while (await hadDay(db, clientId, dayAt(next, clock.timeZone))) next = nextTasksAt(next, clock);
  return next;
}

/** Whether a notification of a workspace's client reaches its owner now: on a device or in a Telegram chat. */
export const isReachable = async (db: Queryable, workspaceId: string, now: Date): Promise<boolean> => (await devicesOf(db, workspaceId, now)).length > 0 || (await chatOfWorkspace(db, workspaceId)) !== undefined;

/** The clients whose tasks of the day are due. */
export async function tasksDue(db: Queryable, now: Date): Promise<string[]> {
  const due = await db.select({ id: clients.id }).from(clients).where(lte(clients.nextAt, now)).orderBy(asc(clients.nextAt), asc(clients.id));
  return due.map(({ id }) => id);
}

/**
 * The best new finds of a client's searches, at most as many as asked for: fresh ones at or above the search's lowest
 * score and smallest budgets, which its user has not opened, marked or saved, that were no task before and that are in no message.
 */
async function bestFinds(tx: Queryable, clientId: string, most: number, now: Date): Promise<string[]> {
  const best = await tx
    .select({ findId: workspaceFinds.findId })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(
      and(
        eq(searches.clientId, clientId),
        isNull(searches.pausedAt),
        eq(workspaceFinds.status, 'new'),
        isNull(workspaceFinds.savedAt),
        gte(workspaceFinds.createdAt, new Date(now.getTime() - FRESH_DAYS * DAY_MS)),
        goodEnough,
        sql`not exists (select 1 from ${clientTasks} where ${clientTasks.workspaceId} = ${workspaceFinds.workspaceId} and ${clientTasks.findId} = ${workspaceFinds.findId})`,
        sql`not exists (select 1 from ${notificationFinds} where ${notificationFinds.workspaceId} = ${workspaceFinds.workspaceId} and ${notificationFinds.findId} = ${workspaceFinds.findId})`
      )
    )
    .orderBy(desc(findScores.intent), desc(workspaceFinds.createdAt), asc(workspaceFinds.findId))
    .limit(most);
  return best.map(({ findId }) => findId);
}

/** The last time a client's tasks were due by `now`, so a worker that was down for days picks those of one day. */
function lastDue(client: typeof clients.$inferSelect, now: Date): Date {
  let due = client.nextAt;
  for (let next = nextTasksAt(due, client); next <= now; next = nextTasksAt(due, client)) due = next;
  return due;
}

/**
 * Picks a due client's sales tasks of the day, once a day, and queues one message of them on each channel it uses, and a look for the ordinary posts that
 * go before them in stealth mode. With
 * no find to pick, the day is recorded and nothing is sent. Counts nothing when another worker has the client or its
 * tasks are not due any more.
 */
export async function pickTasks(tx: Queryable, logger: Logger, clientId: string, now: Date): Promise<Queued> {
  // Before the client, as everywhere: the messages recorded below need the workspace's row, which its deletion locks first.
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, tx.select({ id: clients.workspaceId }).from(clients).where(eq(clients.id, clientId)))).for('key share');
  const [client] = await tx
    .select()
    .from(clients)
    .where(and(eq(clients.id, clientId), lte(clients.nextAt, now)))
    .for('update', { skipLocked: true });
  if (!client) {
    logger.debug({ clientId }, 'Sales tasks not picked: the client changed or another worker has it');
    return NOTHING;
  }
  const { workspaceId, tasksPerDay: wanted, timeZone, notify, email } = client;
  const due = lastDue(client, now);
  if (due > client.nextAt) logger.warn({ clientId, from: client.nextAt, to: due }, 'Sales tasks of earlier days skipped: they were due while no worker ran');
  const day = dayAt(due, timeZone);
  await tx.update(clients).set({ nextAt: nextTasksAt(now, client) }).where(eq(clients.id, clientId));
  if (await hadDay(tx, clientId, day)) {
    logger.debug({ clientId, day }, 'Sales tasks not picked: the client has those of this day or a later one, since its hour or time zone was changed');
    return NOTHING;
  }
  const findIds = await bestFinds(tx, clientId, wanted, now);
  await tx.insert(clientDays).values({ clientId, day, wanted, picked: findIds.length });
  logger.debug({ clientId, day, wanted, picked: findIds.length }, 'Sales tasks picked');
  if (findIds.length === 0) return NOTHING;
  await tx.insert(clientTasks).values(findIds.map(findId => ({ workspaceId, findId, clientId, day })));
  const teller = { id: clientId, workspaceId, kind: 'client' } as const;
  let messages = 0;
  if (notify) {
    messages += (await queueTaskPush(tx, logger, teller, findIds, now)) + (await queueTaskTelegram(tx, logger, teller, findIds, now));
    if (messages === 0) logger.warn({ clientId, day, tasks: findIds.length }, 'Sales tasks sent to no device or Telegram chat: the client’s owner has none that takes notifications');
  }
  if (email) {
    await queueMessage(tx, logger, EMAILS, teller, findIds, now);
    messages += 1;
  }
  await queueTaskPosts({ db: tx, logger, now }, { workspaceId, clientId, day }, await ordinaryNeeded(tx, logger, workspaceId, findIds));
  return { messages, finds: findIds.length };
}
