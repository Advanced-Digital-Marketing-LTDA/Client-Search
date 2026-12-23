import { and, asc, desc, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { EMAILS_OFF } from './alerts/settings.js';
import { nextTasksAt } from './alerts/tasks.js';
import type { Database, Queryable } from './db/client.js';
import { clientDays, clients, clientTasks, finds, findScores, searches, workspaceFinds } from './db/schema.js';
import { ofScore, shown, type ListedFind } from './finds.js';

/** How many of the last days the page of a client shows. */
export const SHOWN_DAYS = 14;

/** What a user sets for a client: how many sales tasks it gets a day, when and how they hear of them, and which searches find them. */
export interface ClientFields {
  name: string;
  tasksPerDay: number;
  hour: number;
  timeZone: string;
  notify: boolean;
  email: boolean;
  searchIds: string[];
}

/** A search picked for a client is not in its workspace, such as once it is deleted. */
export class NoSuchSearch extends Error {
  constructor(workspaceId: string) {
    super(`Client of workspace ${workspaceId} refused: a search it picks is not there`);
  }
}

/** Makes these searches the client's, with no alerts of their own any more, and lets go of its others. */
async function attachSearches(tx: Queryable, logger: Logger, workspaceId: string, clientId: string, searchIds: readonly string[]): Promise<void> {
  // In one order, so two changes at once wait for each other rather than deadlock.
  const locked = await tx
    .select({ id: searches.id, clientId: searches.clientId })
    .from(searches)
    .where(and(eq(searches.workspaceId, workspaceId), or(inArray(searches.id, [...searchIds]), eq(searches.clientId, clientId))))
    .orderBy(asc(searches.id))
    .for('no key update');
  if (searchIds.some(id => !locked.some(search => search.id === id))) {
    logger.warn({ workspaceId, clientId }, 'Client refused: a search picked for it is not in its workspace');
    throw new NoSuchSearch(workspaceId);
  }
  await tx.update(searches).set({ clientId: null }).where(and(eq(searches.clientId, clientId), notInArray(searches.id, [...searchIds])));
  await tx.update(searches).set({ ...EMAILS_OFF, notifySince: null, clientId }).where(inArray(searches.id, [...searchIds]));
}

const clientOf = (workspaceId: string, clientId: string) => and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId));

/**
 * Saves a client with its searches, new or in place of the one `clientId` names, and returns its id, or null when the
 * workspace has no such client. Tasks that are due already still come. Throws a NoSuchSearch, after logging, when a
 * search is not the workspace's.
 */
export async function saveClient(db: Database, logger: Logger, workspaceId: string, clientId: string | null, { searchIds, ...fields }: ClientFields, now: Date): Promise<string | null> {
  const nextAt = nextTasksAt(now, fields);
  const saved = await db.transaction(async tx => {
    const [client] =
      clientId === null
        ? await tx.insert(clients).values({ workspaceId, ...fields, nextAt }).returning({ id: clients.id })
        : await tx.update(clients).set({ ...fields, nextAt: sql`case when ${clients.nextAt} <= ${now} then ${clients.nextAt} else ${nextAt} end` }).where(clientOf(workspaceId, clientId)).returning({ id: clients.id });
    if (client) await attachSearches(tx, logger, workspaceId, client.id, searchIds);
    return client?.id ?? null;
  });
  logger.debug({ workspaceId, clientId: saved, asked: clientId, tasksPerDay: fields.tasksPerDay, searches: searchIds.length }, saved === null ? 'Client not saved: the workspace has no such client' : 'Client saved');
  return saved;
}

/** Deletes a workspace's client with its tasks. Its searches and their finds stay. Returns false when the workspace has no such client. */
export async function deleteClient(db: Queryable, logger: Logger, workspaceId: string, clientId: string): Promise<boolean> {
  const deleted = await db.delete(clients).where(clientOf(workspaceId, clientId)).returning({ id: clients.id });
  logger.debug({ workspaceId, clientId, found: deleted.length > 0 }, 'Client deleted');
  return deleted.length > 0;
}

export type SavedClient = Omit<typeof clients.$inferSelect, 'workspaceId' | 'emailKey'>;

/** A workspace's clients, in the order they were added. */
export async function clientsOf(db: Queryable, logger: Logger, workspaceId: string): Promise<SavedClient[]> {
  const { id, name, tasksPerDay, hour, timeZone, nextAt, notify, email, createdAt } = clients;
  const rows = await db.select({ id, name, tasksPerDay, hour, timeZone, nextAt, notify, email, createdAt }).from(clients).where(eq(clients.workspaceId, workspaceId)).orderBy(asc(createdAt), asc(id));
  logger.debug({ workspaceId, clients: rows.length }, 'Clients read');
  return rows;
}

/** A day of a client: how many tasks it was to get and how many finds were good enough. */
export interface TaskCount {
  day: string;
  wanted: number;
  picked: number;
}

/** The last day of each of a workspace's clients that had one, by the client. */
export async function lastDaysOf(db: Queryable, logger: Logger, workspaceId: string): Promise<Map<string, TaskCount>> {
  const rows = await db
    .selectDistinctOn([clientDays.clientId], { clientId: clientDays.clientId, day: clientDays.day, wanted: clientDays.wanted, picked: sql<number>`(select count(*)::int from ${clientTasks} where ${clientTasks.clientId} = ${clientDays.clientId} and ${clientTasks.day} = ${clientDays.day})` })
    .from(clientDays)
    .innerJoin(clients, eq(clients.id, clientDays.clientId))
    .where(eq(clients.workspaceId, workspaceId))
    .orderBy(clientDays.clientId, desc(clientDays.day));
  logger.debug({ workspaceId, clients: rows.length }, 'Last days of clients read');
  return new Map(rows.map(({ clientId, ...day }) => [clientId, day]));
}

/** The last days of a client, the newest first, each with its tasks, best first. */
export async function daysOf(db: Queryable, logger: Logger, clientId: string): Promise<{ day: string; wanted: number; tasks: ListedFind[] }[]> {
  const days = await db.select({ day: clientDays.day, wanted: clientDays.wanted }).from(clientDays).where(eq(clientDays.clientId, clientId)).orderBy(desc(clientDays.day)).limit(SHOWN_DAYS);
  const tasks = await db
    .select({ day: clientTasks.day, find: shown })
    .from(clientTasks)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, clientTasks.workspaceId), eq(workspaceFinds.findId, clientTasks.findId)))
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .leftJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(and(eq(clientTasks.clientId, clientId), inArray(clientTasks.day, days.map(({ day }) => day))))
    .orderBy(desc(findScores.intent), asc(finds.id));
  logger.debug({ clientId, days: days.length, tasks: tasks.length }, 'Sales tasks read');
  return days.map(each => ({ ...each, tasks: tasks.filter(task => task.day === each.day).map(task => task.find) }));
}
