import { and, asc, desc, eq, gte, isNotNull, isNull, lte, max, ne, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { finds, findScores, jobs, memberships, notificationFinds, notifications, searches, users, workspaceFinds } from '../db/schema.js';
import { ofScore, scoredEnough } from '../finds.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { findsMessage } from '../mail/finds.js';
import { MailNotSent, type Mail, type Mailer } from '../mail/mailer.js';
import { DAY_MS } from '../search/window.js';
import { nextEmailAt } from './schedule.js';
import { emailScheduleOf } from './settings.js';

/** The job that sends one email of new finds. */
export const EMAIL_JOB = 'alert-email';
/** How many times an email is tried: over about 5 hours, so one outlasts a mail server that is down for a while. */
export const EMAIL_ATTEMPTS = 12;
/** The most finds emailed one by one at once; more, as a first run brings, go in one email. */
export const MOST_AT_ONCE = 5;

/** How long the list of searches says that an email could not be sent. */
const FAILURE_SHOWN_MS = 7 * DAY_MS;

/** The key of the job that sends an email, by the id of its record. */
const JOB_KEY = `${EMAIL_JOB}:`;

export interface AlertSettings {
  mailer: Mailer;
  /** The address of the app, which the links in an email lead to. */
  origin: string;
}

export interface AlertCounts {
  /** The searches whose email was due. */
  due: number;
  emails: number;
  finds: number;
}

/** A search whose emails are on, and neither it nor they are paused. */
const emailing = and(isNotNull(searches.emailFrequency), isNull(searches.emailPausedAt), isNull(searches.pausedAt));

/** Records the emails a due search owes its user, with their finds, and queues them. Counts nothing when another worker has the search or its email is not due any more. */
async function queueEmails(tx: Queryable, logger: Logger, searchId: string, now: Date): Promise<Omit<AlertCounts, 'due'>> {
  const none = { emails: 0, finds: 0 };
  const [search] = await tx
    .select()
    .from(searches)
    .where(and(eq(searches.id, searchId), emailing, lte(searches.emailNextAt, now)))
    .for('update', { skipLocked: true });
  const schedule = search ? emailScheduleOf(search) : null;
  if (!search || schedule === null) {
    logger.debug({ searchId }, 'Email alert not queued: the search changed or another worker has it');
    return none;
  }
  await tx.update(searches).set({ emailNextAt: nextEmailAt(now, schedule) }).where(eq(searches.id, searchId));
  const { workspaceId } = search;
  const waiting = await tx
    .select({ findId: workspaceFinds.findId })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(
      and(
        eq(searches.id, searchId),
        // One its user opened, marked or saved is not news to them.
        eq(workspaceFinds.status, 'new'),
        isNull(workspaceFinds.savedAt),
        sql`${workspaceFinds.createdAt} >= ${searches.emailSince}`,
        scoredEnough,
        sql`not exists (select 1 from ${notificationFinds} where ${notificationFinds.workspaceId} = ${workspaceFinds.workspaceId} and ${notificationFinds.findId} = ${workspaceFinds.findId} and ${notificationFinds.channel} = 'email')`
      )
    )
    .orderBy(desc(findScores.intent), asc(workspaceFinds.findId));
  if (waiting.length === 0) {
    logger.debug({ searchId }, 'No email alert: the search has no new finds');
    return none;
  }
  const oneByOne = schedule.frequency === 'immediate' && waiting.length <= MOST_AT_ONCE;
  const emails = oneByOne ? waiting.map(find => [find]) : [waiting];
  for (const told of emails) {
    const { id } = single(await tx.insert(notifications).values({ workspaceId, searchId, channel: 'email', createdAt: now }).returning({ id: notifications.id }));
    await tx.insert(notificationFinds).values(told.map(({ findId }) => ({ workspaceId, findId, channel: 'email' as const, notificationId: id })));
    await enqueueJob(tx, logger, { kind: EMAIL_JOB, payload: { notificationId: id }, runAt: now, dedupeKey: `${JOB_KEY}${id}`, maxAttempts: EMAIL_ATTEMPTS });
    logger.debug({ searchId, notificationId: id, finds: told.length }, 'Email alert queued');
  }
  return { emails: emails.length, finds: waiting.length };
}

/** Records as failed the emails whose job ran out of tries, however it ended, so the searches page tells their user. */
async function recordFailedEmails(db: Queryable, logger: Logger, now: Date): Promise<void> {
  const failed = await db
    .update(notifications)
    .set({ failedAt: now })
    .from(jobs)
    .where(and(isNull(notifications.sentAt), isNull(notifications.failedAt), eq(jobs.dedupeKey, sql`${JOB_KEY} || ${notifications.id}`), eq(jobs.status, 'failed')))
    .returning({ notificationId: notifications.id, workspaceId: notifications.workspaceId, jobId: jobs.id });
  for (const email of failed) logger.error(email, 'Email alert failed: its job ran out of tries');
}

/**
 * Queues the emails of every search whose email is due, each with the finds that search brought since its last. One
 * search that fails does not stop the others; their errors are thrown together at the end. First records the emails
 * queued before that failed for good.
 */
export async function dispatchAlerts(db: Database, logger: Logger, now: Date): Promise<AlertCounts> {
  await recordFailedEmails(db, logger, now);
  const due = await db
    .select({ id: searches.id })
    .from(searches)
    .where(and(emailing, lte(searches.emailNextAt, now)))
    .orderBy(asc(searches.emailNextAt));
  const counts: AlertCounts = { due: due.length, emails: 0, finds: 0 };
  const failures: unknown[] = [];
  for (const { id } of due) {
    try {
      const queued = await db.transaction(tx => queueEmails(tx, logger, id, now));
      counts.emails += queued.emails;
      counts.finds += queued.finds;
    } catch (err) {
      logger.error({ searchId: id, err }, 'Email alert could not be queued');
      failures.push(err);
    }
  }
  logger.debug({ ...counts, failed: failures.length }, 'Email alerts dispatched');
  if (failures.length > 0) throw new AggregateError(failures, `The email alerts of ${failures.length} of ${due.length} searches could not be queued`);
  return counts;
}

const emailPayload = z.object({ notificationId: z.uuid() });

type Notification = typeof notifications.$inferSelect;

/** The confirmed address of the user who owns a notification's workspace. */
async function ownersEmail(db: Queryable, { id, workspaceId }: Notification): Promise<string> {
  const [owner] = await db
    .select({ email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner'), isNotNull(users.emailVerifiedAt)));
  if (!owner) throw new Error(`Workspace ${workspaceId} has no owner with a confirmed address, so notification ${id} cannot be sent`);
  return owner.email;
}

/** Whether a recorded email is over: sent, failed, or given up now since a worker stopped while sending it. */
async function isOver(db: Database, logger: Logger, { id: notificationId, workspaceId, sentAt, failedAt, attemptedAt }: Notification, now: Date): Promise<boolean> {
  if (sentAt !== null || failedAt !== null) {
    logger.debug({ notificationId, sentAt, failedAt }, 'Email alert not sent again: it is over');
    return true;
  }
  if (attemptedAt === null) return false;
  await db.update(notifications).set({ failedAt: now }).where(and(eq(notifications.id, notificationId), isNull(notifications.sentAt)));
  logger.error({ notificationId, workspaceId, attemptedAt }, 'Email alert given up: a worker stopped while sending it, so it may have arrived and is not sent again');
  return true;
}

/** The finds an email tells of that its user still wants to hear of, best first. */
function findsToldBy(db: Queryable, notification: Notification) {
  return db
    .select({ id: finds.id, url: finds.url, site: finds.site, title: finds.title, publishedAt: finds.publishedAt, foundAt: workspaceFinds.createdAt, kind: findScores.type, score: findScores.intent, summary: findScores.summary })
    .from(notificationFinds)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, notificationFinds.workspaceId), eq(workspaceFinds.findId, notificationFinds.findId)))
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .where(and(eq(notificationFinds.notificationId, notification.id), ne(workspaceFinds.status, 'hidden'), sql`${workspaceFinds.createdAt} >= (select ${searches.emailSince} from ${searches} where ${searches.id} = ${notification.searchId})`))
    .orderBy(desc(findScores.intent), asc(finds.id));
}

/** Sends an email unless another worker does, and returns whether it went out. Throws, after logging, when the mail server refused it, so it is tried again. */
async function sendOnce(db: Database, mailer: AlertSettings['mailer'], mail: Mail, { id: notificationId, workspaceId }: Notification, { job, logger, now }: Pick<JobContext, 'job' | 'logger' | 'now'>): Promise<boolean> {
  const isThis = eq(notifications.id, notificationId);
  // Only one worker sends it, also when one stalled past its lease and another took its job over.
  const claimed = await db.update(notifications).set({ attemptedAt: now }).where(and(isThis, isNull(notifications.attemptedAt))).returning({ id: notifications.id });
  if (claimed.length === 0) {
    logger.warn({ notificationId, workspaceId }, 'Email alert left to the worker that is already sending it');
    return false;
  }
  try {
    await mailer.send(mail, 'new finds');
  } catch (err) {
    // Only the mailer can tell that nothing went out.
    if (!(err instanceof MailNotSent) || err.mayHaveArrived) {
      await db.update(notifications).set({ failedAt: now }).where(isThis);
      logger.error({ err, notificationId, workspaceId }, 'Email alert given up: it may have arrived, so it is not sent again');
      return false;
    }
    const waiting = await db.update(notifications).set({ attemptedAt: null }).where(and(isThis, isNull(notifications.failedAt))).returning({ id: notifications.id });
    if (waiting.length === 0) {
      // Another worker gave it up meanwhile, so no job is left to try it again.
      await db.delete(notifications).where(isThis);
      logger.error({ err, notificationId, workspaceId }, 'Email alert dropped: the mail server refused it after it was given up, so its finds can be emailed again');
      return false;
    }
    logger.error({ err, notificationId, workspaceId, attempt: job.attempt }, 'Email alert not sent: the mail server refused it');
    throw err;
  }
  await db.update(notifications).set({ sentAt: now, failedAt: null }).where(isThis);
  return true;
}

/** What an email says of its search: its name, and the key its links carry. */
function linkedSearch({ id, name, emailKey }: typeof searches.$inferSelect) {
  if (emailKey === null) throw new Error(`Search ${id} has no key for the links in its emails, so none can be sent`);
  return { id, name, emailKey };
}

/**
 * Sends one recorded email of new finds. An email its user no longer wants, since they paused or turned off the
 * search's emails, also when they resumed them since, or hid its finds, is dropped with its record, so a find that was never emailed can still be. One the
 * mail server refused is tried again. One whose worker stopped or whose connection broke while sending it may have
 * arrived, so it is not sent again, and is recorded as failed.
 */
export async function sendAlert(db: Database, { mailer, origin }: AlertSettings, payload: unknown, context: Pick<JobContext, 'job' | 'logger' | 'now'>): Promise<void> {
  const { logger, now } = context;
  const { notificationId } = emailPayload.parse(payload);
  const isThis = eq(notifications.id, notificationId);
  const [email] = await db
    .select({ notification: notifications, search: searches, wanted: sql<boolean>`${emailing}` })
    .from(notifications)
    .leftJoin(searches, eq(searches.id, notifications.searchId))
    .where(isThis);
  if (!email) {
    logger.info({ notificationId }, 'Email alert not sent: its workspace was deleted or its finds expired');
    return;
  }
  const { notification } = email;
  const { workspaceId } = notification;
  if (await isOver(db, logger, notification, now)) return;
  const search = email.wanted ? email.search : null;
  const told = await findsToldBy(db, notification);
  if (!search || told.length === 0) {
    await db.delete(notifications).where(isThis);
    logger.info({ notificationId, workspaceId, searchId: notification.searchId, finds: told.length }, 'Email alert dropped: its search is gone, paused or emails no more, or its finds were hidden or came before its emails were resumed');
    return;
  }
  const mail = findsMessage(await ownersEmail(db, notification), origin, linkedSearch(search), told, now);
  if (await sendOnce(db, mailer, mail, notification, context)) logger.info({ notificationId, workspaceId, searchId: search.id, finds: told.length }, 'Email alert sent');
}

/** The searches of a workspace with an email of finds that could not be sent in the last week, and when the newest failed. */
export async function failedEmails(db: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<Map<string, Date>> {
  const rows = await db
    .select({ searchId: notifications.searchId, failedAt: max(notifications.failedAt) })
    .from(notifications)
    .where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.channel, 'email'), gte(notifications.failedAt, new Date(now.getTime() - FAILURE_SHOWN_MS))))
    .groupBy(notifications.searchId);
  const failed = new Map(rows.flatMap(({ searchId, failedAt }) => (searchId !== null && failedAt !== null ? [[searchId, failedAt] as const] : [])));
  logger.debug({ workspaceId, failed: failed.size }, 'Failed email alerts read');
  return failed;
}
