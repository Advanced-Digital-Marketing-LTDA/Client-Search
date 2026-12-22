import { and, asc, desc, eq, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { finds, findScores, jobs, notificationFinds, notifications, searches, workspaceFinds } from '../db/schema.js';
import { ofScore } from '../finds.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { recordMessage, toldBy, type AlertChannel } from './record.js';

/** How many times a message is tried: over about 5 hours, so one outlasts a server that is down for a while. */
export const SEND_ATTEMPTS = 12;

/** A channel that sends each message to one place, where the same message twice would show twice. */
export interface SendOnce {
  channel: AlertChannel;
  /** The job that sends one message. */
  job: string;
  /** What the logs call a message. */
  label: string;
  /** Who takes the messages, as the logs name them. */
  taker: string;
  /** Why a message is dropped, for the logs. */
  dropped: string;
  /** What holds for a search that still sends messages on this channel. */
  wanted: SQL | undefined;
  /** Whether an error says for certain that a message did not go out. */
  notSent: (err: unknown) => boolean;
  /** Shows the user of a workspace that a message was given up, on a channel whose page does not read that from the message. */
  gaveUp?: (db: Queryable, workspaceId: string, now: Date) => Promise<unknown>;
}

/** Records a message that tells of these finds of a search and queues its sending. */
export async function queueMessage(tx: Queryable, logger: Logger, { channel, job, label }: SendOnce, search: { id: string; workspaceId: string }, findIds: readonly string[], now: Date): Promise<void> {
  const notificationId = await recordMessage(tx, search, channel, findIds, now);
  await enqueueJob(tx, logger, { kind: job, payload: { notificationId }, runAt: now, dedupeKey: `${job}:${notificationId}`, maxAttempts: SEND_ATTEMPTS });
  logger.debug({ searchId: search.id, notificationId, finds: findIds.length }, `${label} queued`);
}

/** Records as failed the messages whose job ran out of tries, however it ended. */
export async function recordFailed(db: Queryable, logger: Logger, { channel, job, label, gaveUp }: SendOnce, now: Date): Promise<void> {
  const failed = await db
    .update(notifications)
    .set({ failedAt: now })
    .from(jobs)
    .where(and(eq(notifications.channel, channel), isNull(notifications.sentAt), isNull(notifications.failedAt), eq(jobs.dedupeKey, sql`${`${job}:`} || ${notifications.id}`), eq(jobs.status, 'failed')))
    .returning({ notificationId: notifications.id, workspaceId: notifications.workspaceId, jobId: jobs.id });
  for (const message of failed) {
    logger.error(message, `${label} failed: its job ran out of tries`);
    await gaveUp?.(db, message.workspaceId, now);
  }
}

const payloadOf = z.object({ notificationId: z.uuid() });

/** The finds a recorded message still tells of, best first, without those its user hid. */
const stillTold = (db: Queryable, notificationId: string, channel: AlertChannel) =>
  db
    .select({ id: finds.id, url: finds.url, site: finds.site, title: finds.title, publishedAt: finds.publishedAt, foundAt: workspaceFinds.createdAt, kind: findScores.type, score: findScores.intent, summary: findScores.summary })
    .from(notificationFinds)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, notificationFinds.workspaceId), eq(workspaceFinds.findId, notificationFinds.findId)))
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .where(and(toldBy(notificationId, channel), ne(workspaceFinds.status, 'hidden')))
    .orderBy(desc(findScores.intent), asc(finds.id));

/** A recorded message that is due, with its search and what it tells of. */
export interface DueMessage {
  id: string;
  workspaceId: string;
  createdAt: Date;
  search: typeof searches.$inferSelect;
  told: Awaited<ReturnType<typeof stillTold>>;
}

/**
 * Sends one recorded message. One its user no longer wants, since they paused or turned off the search's messages, also
 * when they resumed them since, or hid its finds, is dropped with its record, so a find that was never told of can still
 * be. One that was refused is tried again. One whose worker stopped or whose connection broke while sending it may have
 * arrived, so it is not sent again, and is recorded as failed. `ready` makes the message before it counts as tried and
 * returns what sends it, or null when there is nobody to send it to any more, which drops it too.
 */
export async function sendMessage(db: Queryable, { channel, label, taker, dropped, wanted, notSent, gaveUp }: SendOnce, payload: unknown, { job, logger, now }: Pick<JobContext, 'job' | 'logger' | 'now'>, ready: (message: DueMessage) => Promise<(() => Promise<void>) | null>): Promise<void> {
  const { notificationId } = payloadOf.parse(payload);
  const isThis = eq(notifications.id, notificationId);
  const [row] = await db
    .select({ notification: notifications, search: searches, wanted: sql<boolean>`${wanted}` })
    .from(notifications)
    .leftJoin(searches, eq(searches.id, notifications.searchId))
    .where(isThis);
  if (!row) {
    logger.info({ notificationId }, `${label} not sent: its workspace was deleted or its finds expired`);
    return;
  }
  const { notification, search } = row;
  const { workspaceId } = notification;
  if (notification.sentAt !== null || notification.failedAt !== null) {
    logger.debug({ notificationId, sentAt: notification.sentAt, failedAt: notification.failedAt }, `${label} not sent again: it is over`);
    return;
  }
  if (notification.attemptedAt !== null) {
    await db.update(notifications).set({ failedAt: now }).where(and(isThis, isNull(notifications.sentAt)));
    logger.error({ notificationId, workspaceId, attemptedAt: notification.attemptedAt }, `${label} given up: a worker stopped while sending it, so it may have arrived and is not sent again`);
    await gaveUp?.(db, workspaceId, now);
    return;
  }
  const told = await stillTold(db, notificationId, channel);
  const send = search && row.wanted && told.length > 0 ? await ready({ id: notificationId, workspaceId, createdAt: notification.createdAt, search, told }) : null;
  if (send === null) {
    await db.delete(notifications).where(isThis);
    logger.info({ notificationId, workspaceId, searchId: notification.searchId, finds: told.length }, `${label} dropped: ${dropped}`);
    return;
  }
  // Only one worker sends it, also when one stalled past its lease and another took its job over.
  const claimed = await db.update(notifications).set({ attemptedAt: now }).where(and(isThis, isNull(notifications.attemptedAt))).returning({ id: notifications.id });
  if (claimed.length === 0) {
    logger.warn({ notificationId, workspaceId }, `${label} left to the worker that is already sending it`);
    return;
  }
  try {
    await send();
  } catch (err) {
    if (!notSent(err)) {
      await db.update(notifications).set({ failedAt: now }).where(isThis);
      logger.error({ err, notificationId, workspaceId }, `${label} given up: it may have arrived, so it is not sent again`);
      return;
    }
    await db.update(notifications).set({ attemptedAt: null }).where(isThis);
    logger.error({ err, notificationId, workspaceId, attempt: job.attempt }, `${label} not sent: ${taker} refused it`);
    throw err;
  }
  await db.update(notifications).set({ sentAt: now, failedAt: null }).where(isThis);
  logger.info({ notificationId, workspaceId, searchId: notification.searchId, finds: told.length }, `${label} sent`);
}
