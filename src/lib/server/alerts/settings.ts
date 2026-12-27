import { and, asc, eq, isNotNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { clients, mapSearches, mapWatches, searches } from '../db/schema.js';
import { searchName } from '../map/leads.js';
import { tellerId, type Teller } from './record.js';
import { emailSchedule, nextEmailAt, type EmailSchedule } from './schedule.js';

type EmailFields = Pick<typeof searches.$inferSelect, 'emailFrequency' | 'emailHour' | 'emailWeekday' | 'emailTimeZone' | 'emailNextAt' | 'emailSince'>;
export const EMAILS_OFF = { emailFrequency: null, emailHour: null, emailWeekday: null, emailTimeZone: null, emailNextAt: null, emailSince: null, emailPausedAt: null };

/** What a search stores to email the finds that come from `now` on, or to email none. Emails that stay on keep whether they are paused. */
export function emailFields(schedule: EmailSchedule | null, now: Date): EmailFields {
  if (schedule === null) return EMAILS_OFF;
  return {
    emailFrequency: schedule.frequency,
    emailHour: 'hour' in schedule ? schedule.hour : null,
    emailWeekday: 'weekday' in schedule ? schedule.weekday : null,
    emailTimeZone: 'timeZone' in schedule ? schedule.timeZone : null,
    emailNextAt: nextEmailAt(now, schedule),
    emailSince: now
  };
}

/** When a search emails its new finds, or null when it emails none. */
export function emailScheduleOf(search: Pick<EmailFields, 'emailFrequency' | 'emailHour' | 'emailWeekday' | 'emailTimeZone'>): EmailSchedule | null {
  if (search.emailFrequency === null) return null;
  return emailSchedule.parse({ frequency: search.emailFrequency, hour: search.emailHour, weekday: search.emailWeekday, timeZone: search.emailTimeZone });
}

/** A search, client or watch of a workspace. */
interface Own {
  workspaceId: string;
  id: string;
}

/** Pauses the emails of a workspace's search, or resumes them for the finds that come from `now` on; the inbox keeps the earlier ones. Returns false when the workspace has no such search or it emails no finds. */
export function pauseEmails(db: Database, logger: Logger, { workspaceId, id: searchId }: Own, { pause, now }: { pause: boolean; now: Date }): Promise<boolean> {
  return db.transaction(async tx => {
    const [search] = await tx
      .select()
      .from(searches)
      .where(and(eq(searches.id, searchId), eq(searches.workspaceId, workspaceId)))
      .for('update');
    const schedule = search ? emailScheduleOf(search) : null;
    const found = search !== undefined && schedule !== null;
    // Resuming emails that are not paused changes nothing, as the finds that wait would be dropped.
    if (found && pause !== (search.emailPausedAt !== null)) await tx.update(searches).set(pause ? { emailPausedAt: now } : { ...emailFields(schedule, now), emailPausedAt: null }).where(eq(searches.id, searchId));
    logger.debug({ workspaceId, searchId, pause, found }, 'Email alerts of a search paused or resumed');
    return found;
  });
}

/** Stops the emails of a client's daily tasks, which stay in the app. Returns false when the workspace has no such client or it sends none. */
export async function stopClientEmails(db: Queryable, logger: Logger, { workspaceId, id: clientId }: Own): Promise<boolean> {
  const stopped = await db
    .update(clients)
    .set({ email: false })
    .where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId), eq(clients.email, true)))
    .returning({ id: clients.id });
  logger.debug({ workspaceId, clientId, stopped: stopped.length }, 'Emails of a client’s tasks stopped');
  return stopped.length > 0;
}

/** Stops the emails of a watch's new listings, which stay in the app. Returns false when the workspace has no such watch or it sends none. */
export async function stopWatchEmails(db: Queryable, logger: Logger, { workspaceId, id: watchId }: Own): Promise<boolean> {
  const stopped = await db
    .update(mapWatches)
    .set({ emailSince: null })
    .where(and(eq(mapWatches.searchId, watchId), eq(mapWatches.workspaceId, workspaceId), isNotNull(mapWatches.emailSince)))
    .returning({ id: mapWatches.searchId });
  logger.debug({ workspaceId, watchId, stopped: stopped.length }, 'Emails of a watch’s new listings stopped');
  return stopped.length > 0;
}

/** Turns off the emails of every search, client and watch of a workspace, and returns how many sent any. */
export function stopEmails(db: Database, logger: Logger, workspaceId: string): Promise<number> {
  return db.transaction(async tx => {
    // Clients before searches, the order everything that locks both takes them in.
    const quietClients = await tx
      .update(clients)
      .set({ email: false })
      .where(and(eq(clients.workspaceId, workspaceId), eq(clients.email, true)))
      .returning({ id: clients.id });
    // In the order runs lock them, so the two wait for each other rather than deadlock.
    await tx.select({ id: searches.id }).from(searches).where(eq(searches.workspaceId, workspaceId)).orderBy(asc(searches.id)).for('no key update');
    const quietSearches = await tx
      .update(searches)
      .set(EMAILS_OFF)
      .where(and(eq(searches.workspaceId, workspaceId), isNotNull(searches.emailFrequency)))
      .returning({ id: searches.id });
    const quietWatches = await tx
      .update(mapWatches)
      .set({ emailSince: null })
      .where(and(eq(mapWatches.workspaceId, workspaceId), isNotNull(mapWatches.emailSince)))
      .returning({ id: mapWatches.searchId });
    logger.debug({ workspaceId, searches: quietSearches.length, clients: quietClients.length, watches: quietWatches.length }, 'Email alerts turned off');
    return quietSearches.length + quietClients.length + quietWatches.length;
  });
}

/** Whether any search, client or watch of a workspace sends emails. */
async function anyEmails(db: Queryable, workspaceId: string): Promise<boolean> {
  const counts = [
    await db.$count(searches, and(eq(searches.workspaceId, workspaceId), isNotNull(searches.emailFrequency))),
    await db.$count(clients, and(eq(clients.workspaceId, workspaceId), eq(clients.email, true))),
    await db.$count(mapWatches, and(eq(mapWatches.workspaceId, workspaceId), isNotNull(mapWatches.emailSince)))
  ];
  return counts.some(count => count > 0);
}

/** What sends emails, as the links in them name it. */
interface EmailSender extends Own {
  name: string;
  kind: Teller['kind'];
  on: boolean;
  /** When its emails were paused; only a search's can be. */
  pausedAt: Date | null;
}

const searchOfKey = async (db: Queryable, key: string): Promise<EmailSender | undefined> => {
  const [search] = await db.select({ id: searches.id, workspaceId: searches.workspaceId, name: searches.name, on: isNotNull(searches.emailFrequency).mapWith(Boolean), pausedAt: searches.emailPausedAt }).from(searches).where(eq(searches.emailKey, key));
  return search && { ...search, kind: 'search' };
};
const clientOfKey = async (db: Queryable, key: string): Promise<EmailSender | undefined> => {
  const [client] = await db.select({ id: clients.id, workspaceId: clients.workspaceId, name: clients.name, on: clients.email }).from(clients).where(eq(clients.emailKey, key));
  return client && { ...client, kind: 'client', pausedAt: null };
};
const watchOfKey = async (db: Queryable, key: string): Promise<EmailSender | undefined> => {
  const [watch] = await db.select({ id: mapWatches.searchId, workspaceId: mapWatches.workspaceId, kind: mapSearches.kind, place: mapSearches.place, since: mapWatches.emailSince }).from(mapWatches).innerJoin(mapSearches, eq(mapSearches.id, mapWatches.searchId)).where(eq(mapWatches.emailKey, key));
  return watch && { id: watch.id, workspaceId: watch.workspaceId, name: searchName(watch), kind: 'watch', on: watch.since !== null, pausedAt: null };
};

/** The search, client or watch whose emails carry this key in their links, and whether anything of its workspace sends emails. Null when there is none, such as once it is deleted. */
export async function senderOfEmailKey(db: Queryable, logger: Logger, key: string): Promise<(EmailSender & { anyOn: boolean }) | null> {
  const sender = (await searchOfKey(db, key)) ?? (await clientOfKey(db, key)) ?? (await watchOfKey(db, key));
  logger.debug(sender ? tellerId(sender) : {}, 'Link of an email alert looked up');
  return sender ? { ...sender, anyOn: await anyEmails(db, sender.workspaceId) } : null;
}
