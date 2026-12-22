import { and, eq, exists, isNotNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { searches } from '../db/schema.js';
import { emailSchedule, nextEmailAt, type EmailSchedule } from './schedule.js';

type EmailFields = Pick<typeof searches.$inferSelect, 'emailFrequency' | 'emailHour' | 'emailWeekday' | 'emailTimeZone' | 'emailNextAt' | 'emailSince'>;
const EMAILS_OFF = { emailFrequency: null, emailHour: null, emailWeekday: null, emailTimeZone: null, emailNextAt: null, emailSince: null, emailPausedAt: null };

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

/** Pauses the emails of a workspace's search, or resumes them for the finds that come from `now` on; the inbox keeps the earlier ones. Returns false when the workspace has no such search or it emails no finds. */
export async function pauseEmails(db: Database, logger: Logger, workspaceId: string, searchId: string, pause: boolean, now: Date): Promise<boolean> {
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

/** Turns off the emails of every search of a workspace, and returns how many sent any. */
export async function stopEmails(db: Queryable, logger: Logger, workspaceId: string): Promise<number> {
  const stopped = await db
    .update(searches)
    .set(EMAILS_OFF)
    .where(and(eq(searches.workspaceId, workspaceId), isNotNull(searches.emailFrequency)))
    .returning({ id: searches.id });
  logger.debug({ workspaceId, stopped: stopped.length }, 'Email alerts turned off');
  return stopped.length;
}

/** The search whose emails carry this key in their links, and whether any search of its workspace sends emails. Null when there is none, such as once it is deleted. */
export async function searchOfEmailKey(db: Queryable, logger: Logger, key: string) {
  const all = alias(searches, 'all_searches');
  const [search] = await db
    .select({ id: searches.id, workspaceId: searches.workspaceId, name: searches.name, on: isNotNull(searches.emailFrequency).mapWith(Boolean), pausedAt: searches.emailPausedAt, anyOn: exists(db.select({ id: all.id }).from(all).where(and(eq(all.workspaceId, searches.workspaceId), isNotNull(all.emailFrequency)))).mapWith(Boolean) })
    .from(searches)
    .where(eq(searches.emailKey, key));
  logger.debug({ searchId: search?.id ?? null }, 'Link of an email alert looked up');
  return search ?? null;
}
