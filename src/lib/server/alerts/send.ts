import { and, asc, desc, eq, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { OrdinaryFirst } from '../../tasks.js';
import type { Queryable } from '../db/client.js';
import { clients, finds, findScores, jobs, notificationFinds, notifications, searches, workspaceFinds } from '../db/schema.js';
import { guarded, ordinaryFirst, type Guarded } from '../communities.js';
import { ofScore } from '../finds.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { toldListings, watchOf, type ToldListing, type Watch } from './listings.js';
import { recordMessage, tellerId, toldBy, type AlertChannel, type Teller } from './record.js';

/** How many times a message is tried: over about 5 hours, so one outlasts a server that is down for a while. */
export const SEND_ATTEMPTS = 12;

/** A recorded message: whose it is and when it was made. */
export type Recorded = Pick<typeof notifications.$inferSelect, 'id' | 'workspaceId' | 'createdAt'>;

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
  /** What holds for a search or client that still sends messages on this channel. */
  wanted: SQL | undefined;
  /** Whether an error says for certain that a message did not go out. */
  notSent: (err: unknown) => boolean;
  /** Shows the user of a workspace that a message was given up, on a channel whose page does not read that from the message. */
  gaveUp?: (db: Queryable, message: Recorded, now: Date) => Promise<unknown>;
}

/** Records a message that tells of these finds of a search or client, or businesses of a watch, and queues its sending. */
export async function queueMessage(tx: Queryable, logger: Logger, { channel, job, label }: SendOnce, teller: Teller, findIds: readonly string[], now: Date): Promise<void> {
  const notificationId = await recordMessage(tx, teller, channel, findIds, now);
  await enqueueJob(tx, logger, { kind: job, payload: { notificationId }, runAt: now, dedupeKey: `${job}:${notificationId}`, maxAttempts: SEND_ATTEMPTS });
  logger.debug({ ...tellerId(teller), notificationId, finds: findIds.length }, `${label} queued`);
}

/** Records as failed the messages whose job ran out of tries, however it ended. */
export async function recordFailed(db: Queryable, logger: Logger, { channel, job, label, gaveUp }: SendOnce, now: Date): Promise<void> {
  const failed = await db
    .update(notifications)
    .set({ failedAt: now })
    .from(jobs)
    .where(and(eq(notifications.channel, channel), isNull(notifications.sentAt), isNull(notifications.failedAt), eq(jobs.dedupeKey, sql`${job}::text || ':' || ${notifications.id}`), eq(jobs.status, 'failed')))
    .returning({ message: { id: notifications.id, workspaceId: notifications.workspaceId, createdAt: notifications.createdAt }, jobId: jobs.id });
  for (const { message, jobId } of failed) {
    logger.error({ notificationId: message.id, workspaceId: message.workspaceId, jobId }, `${label} failed: its job ran out of tries`);
    await gaveUp?.(db, message, now);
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

/** The search or client a message is of, as the message names it and links to it. */
export interface Sender {
  id: string;
  name: string;
  client: boolean;
  /** In stealth mode, what goes before a client's tasks; nothing for a search. */
  first: OrdinaryFirst[];
}

/** A recorded message of finds that is due, with who sends it and what it tells of. */
export interface DueFinds extends Recorded {
  watch: null;
  from: Sender & { emailKey: string | null };
  told: Guarded<Awaited<ReturnType<typeof stillTold>>[number]>[];
}

/** A recorded message of new listings that is due. */
export interface DueListings extends Recorded {
  watch: Watch & { emailKey: string | null };
  told: ToldListing[];
}
export type DueMessage = DueFinds | DueListings;

type SendContext = Pick<JobContext, 'job' | 'logger' | 'now'>;
type Send = () => Promise<void>;
/** What sending a message takes: the database, the channel it goes out on, and the job that sends it. */
interface Sending {
  db: Queryable;
  channel: SendOnce;
  context: SendContext;
}

/** Whether a recorded message is over: sent, failed, or given up now since a worker stopped while sending it. */
async function isOver({ db, channel: { label, gaveUp }, context: { logger, now } }: Sending, notification: typeof notifications.$inferSelect): Promise<boolean> {
  const { id: notificationId, workspaceId, sentAt, failedAt, attemptedAt } = notification;
  if (sentAt !== null || failedAt !== null) {
    logger.debug({ notificationId, sentAt, failedAt }, `${label} not sent again: it is over`);
    return true;
  }
  if (attemptedAt === null) return false;
  await db.update(notifications).set({ failedAt: now }).where(and(eq(notifications.id, notificationId), isNull(notifications.sentAt)));
  logger.error({ notificationId, workspaceId, attemptedAt }, `${label} given up: a worker stopped while sending it, so it may have arrived and is not sent again`);
  await gaveUp?.(db, notification, now);
  return true;
}

/** Sends a message unless another worker does, and returns whether it went out. Throws, after logging, when it was refused, so it is tried again. */
async function sendIt({ db, channel: { label, taker, notSent }, context: { job, logger, now } }: Sending, { id: notificationId, workspaceId }: Recorded, send: Send): Promise<boolean> {
  const isThis = eq(notifications.id, notificationId);
  // Only one worker sends it, also when one stalled past its lease and another took its job over.
  const claimed = await db.update(notifications).set({ attemptedAt: now }).where(and(isThis, isNull(notifications.attemptedAt))).returning({ id: notifications.id });
  if (claimed.length === 0) {
    logger.warn({ notificationId, workspaceId }, `${label} left to the worker that is already sending it`);
    return false;
  }
  try {
    await send();
  } catch (err) {
    if (!notSent(err)) {
      await db.update(notifications).set({ failedAt: now }).where(isThis);
      logger.error({ err, notificationId, workspaceId }, `${label} given up: it may have arrived, so it is not sent again`);
      return false;
    }
    const waiting = await db.update(notifications).set({ attemptedAt: null }).where(and(isThis, isNull(notifications.failedAt))).returning({ id: notifications.id });
    if (waiting.length === 0) {
      // Another worker gave it up meanwhile, so no job is left to try it again.
      await db.delete(notifications).where(isThis);
      logger.error({ err, notificationId, workspaceId }, `${label} dropped: ${taker} refused it after it was given up, so its finds can go in another`);
      return false;
    }
    logger.error({ err, notificationId, workspaceId, attempt: job.attempt }, `${label} not sent: ${taker} refused it`);
    throw err;
  }
  await db.update(notifications).set({ sentAt: now, failedAt: null }).where(isThis);
  return true;
}

/** Who sends a message to its workspace, its search or its client, with what goes before a client's tasks. Null when both are gone. */
async function senderOf({ db, context: { logger } }: Sending, { notification, search, client }: { notification: Recorded; search: typeof searches.$inferSelect | null; client: typeof clients.$inferSelect | null }, told: readonly { id: string }[]): Promise<DueFinds['from'] | null> {
  const from = search ?? client;
  if (!from) return null;
  const first = client === null ? [] : await ordinaryFirst(db, logger, notification.workspaceId, told.map(({ id }) => id));
  return { id: from.id, name: from.name, emailKey: from.emailKey, client: client !== null, first };
}

/** A recorded message of new listings, or null when its watch was stopped or tells of none of them any more. */
async function dueListings({ db, channel: { channel }, context: { logger } }: Sending, notification: Recorded, watchId: string): Promise<DueListings | null> {
  const told = await toldListings(db, logger, notification.id, channel);
  const watch = await watchOf(db, logger, watchId);
  return watch && told.length > 0 ? { ...notification, watch, told } : null;
}

/** A recorded message of finds, or null when its search or client is gone or sends none any more, or its finds were hidden. */
async function dueFinds(sending: Sending, row: { notification: Recorded; search: typeof searches.$inferSelect | null; client: typeof clients.$inferSelect | null; wanted: boolean }): Promise<DueFinds | null> {
  const { db, channel: { channel }, context: { logger } } = sending;
  const { notification, wanted } = row;
  if (!wanted) return null;
  const told = await stillTold(db, notification.id, channel);
  const from = await senderOf(sending, row, told);
  return from && told.length > 0 ? { ...notification, watch: null, from, told: await guarded(db, logger, notification.workspaceId, told) } : null;
}

/**
 * Sends one recorded message. One its user no longer wants, since they paused or turned off the search's or client's messages, also
 * when they resumed them since, or hid its finds, is dropped with its record, so a find that was never told of can still
 * be. One that was refused is tried again. One whose worker stopped or whose connection broke while sending it may have
 * arrived, so it is not sent again, and is recorded as failed. `ready` makes the message before it counts as tried and
 * returns what sends it, or null when there is nobody to send it to any more, which drops it too.
 */
export async function sendMessage(db: Queryable, channel: SendOnce, payload: unknown, context: SendContext, ready: (message: DueMessage) => Promise<Send | null>): Promise<void> {
  const sending = { db, channel, context };
  const { label, dropped, wanted } = channel;
  const { logger } = context;
  const { notificationId } = payloadOf.parse(payload);
  const isThis = eq(notifications.id, notificationId);
  const [row] = await db
    .select({ notification: notifications, search: searches, client: clients, wanted: sql<boolean>`${wanted}` })
    .from(notifications)
    .leftJoin(searches, eq(searches.id, notifications.searchId))
    .leftJoin(clients, eq(clients.id, notifications.clientId))
    .where(isThis);
  if (!row) {
    logger.info({ notificationId }, `${label} not sent: its workspace was deleted or its finds expired`);
    return;
  }
  const { notification } = row;
  const { workspaceId, searchId, clientId, watchId } = notification;
  if (await isOver(sending, notification)) return;
  const message = await (watchId === null ? dueFinds(sending, row) : dueListings(sending, notification, watchId));
  const about = { notificationId, workspaceId, searchId, clientId, watchId, finds: message?.told.length ?? 0 };
  const send = message && (await ready(message));
  if (send === null) {
    await db.delete(notifications).where(isThis);
    logger.info(about, `${label} dropped: ${dropped}`);
    return;
  }
  if (await sendIt(sending, notification, send)) logger.info(about, `${label} sent`);
}
