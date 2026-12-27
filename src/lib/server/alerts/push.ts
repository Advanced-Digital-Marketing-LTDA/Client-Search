import { createECDH } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { generateRequestDetails } from 'web-push';
import { z } from 'zod';
import type { PushMessage } from '../../push-message.js';
import { ordinaryLines } from '../../tasks.js';
import { shortened } from '../../text.js';
import { ordinaryFirst } from '../communities.js';
import type { Database, Queryable } from '../db/client.js';
import { clients, finds, findScores, memberships, notificationFinds, notifications, pushDevices, searches, sessions, workspaceFinds } from '../db/schema.js';
import { ofScore } from '../finds.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { logRefusal } from '../search/http.js';
import { NOTHING, type Queued } from './email.js';
import { listPath, titleOf } from '../mail/finds.js';
import { listingsPush, toldListings, watchOf } from './listings.js';
import { recordMessage, tellerId, toldBy, waitingFinds, type Teller } from './record.js';
import type { Sender } from './send.js';

/** The job that sends one notification to one device. */
export const PUSH_JOB = 'alert-push';
/** How many times a notification is tried, over about 10 minutes: later than that, the find is in the inbox anyway. */
export const PUSH_ATTEMPTS = 5;
/** How long a push service keeps a notification for a device that is off. */
const KEPT_SECONDS = 86_400;
const PUSH_TIMEOUT_MS = 15_000;
/** The longest title or summary a notification carries; phones show less, and a push service takes at most 4 KB. */
const LONGEST_TEXT = 200;
/** The longest title of a task in a list of up to 10. */
const LISTED_TEXT = 70;

export interface PushSettings {
  /** The key browsers know the app by, and the one that signs its notifications, in base64url. */
  publicKey: string;
  privateKey: string;
  /** How a push service reaches the app's operator, as a mailto: address. */
  contact: string;
}

/** The keys of the app for push services, from PUSH_PRIVATE_KEY. */
export function pushKeys(privateKey: Buffer): Pick<PushSettings, 'publicKey' | 'privateKey'> {
  const curve = createECDH('prime256v1');
  curve.setPrivateKey(privateKey);
  return { publicKey: curve.getPublicKey('base64url'), privateKey: privateKey.toString('base64url') };
}

/** A search that notifies its owner and is not paused. */
export const notifying = and(isNotNull(searches.notifySince), isNull(searches.pausedAt));

/** A search that notifies its owner, locked, unless it changed or another worker has it. */
export async function notifyingSearch(tx: Queryable, searchId: string) {
  const [search] = await tx
    .select()
    .from(searches)
    .where(and(eq(searches.id, searchId), notifying))
    .for('update', { skipLocked: true });
  return search;
}

/** A device of the workspace's owner that takes notifications and is still signed in. */
const liveDevices = (db: Queryable, now: Date) =>
  db
    .select({ id: pushDevices.id, workspaceId: memberships.workspaceId, createdAt: pushDevices.createdAt })
    .from(pushDevices)
    .innerJoin(sessions, eq(sessions.id, pushDevices.sessionId))
    .innerJoin(memberships, and(eq(memberships.userId, sessions.userId), eq(memberships.role, 'owner')))
    .where(and(isNull(pushDevices.endedAt), gt(sessions.expiresAt, now)))
    .as('live_devices');

/** The searches that notify devices, of owners who have one. */
export async function pushesDue(db: Queryable, now: Date): Promise<string[]> {
  const live = liveDevices(db, now);
  const due = await db.selectDistinct({ id: searches.id }).from(searches).innerJoin(live, eq(live.workspaceId, searches.workspaceId)).where(notifying).orderBy(asc(searches.id));
  return due.map(({ id }) => id);
}

/** The devices of a workspace's owner that take notifications, the first turned on first. */
export function devicesOf(tx: Queryable, workspaceId: string, now: Date) {
  const live = liveDevices(tx, now);
  return tx.select().from(live).where(eq(live.workspaceId, workspaceId)).orderBy(asc(live.createdAt));
}

/** Records one notification of these finds, or businesses of a watch, and queues it for each of these devices. */
export async function queueFor(tx: Queryable, logger: Logger, devices: readonly { id: string }[], teller: Teller, findIds: readonly string[], now: Date): Promise<void> {
  const notificationId = await recordMessage(tx, teller, 'push', findIds, now);
  for (const { id: deviceId } of devices) await enqueueJob(tx, logger, { kind: PUSH_JOB, payload: { notificationId, deviceId }, runAt: now, dedupeKey: `${PUSH_JOB}:${notificationId}:${deviceId}`, maxAttempts: PUSH_ATTEMPTS });
  logger.debug({ ...tellerId(teller), notificationId, finds: findIds.length, devices: devices.length }, 'Notification queued');
}

/** Queues a notification of a client's tasks for each of the owner's devices, and returns how many notifications: none when no device takes any. */
export async function queueTaskPush(tx: Queryable, logger: Logger, client: Teller, findIds: readonly string[], now: Date): Promise<number> {
  const devices = await devicesOf(tx, client.workspaceId, now);
  if (devices.length === 0) {
    logger.debug({ clientId: client.id }, 'Notification not queued: no device of its owner takes any');
    return 0;
  }
  await queueFor(tx, logger, devices, client, findIds, now);
  return 1;
}

/** Records one notification of a search's waiting finds and queues it for each device. It tells of no find that came before the first of them was turned on. */
export async function queuePush(tx: Queryable, logger: Logger, searchId: string, now: Date): Promise<Queued> {
  const search = await notifyingSearch(tx, searchId);
  if (!search) {
    logger.debug({ searchId }, 'Notification not queued: the search changed or another worker has it');
    return NOTHING;
  }
  const devices = await devicesOf(tx, search.workspaceId, now);
  const [first] = devices;
  if (!first) {
    logger.debug({ searchId }, 'Notification not queued: no device of its owner takes any');
    return NOTHING;
  }
  const waiting = await waitingFinds(tx, searchId, 'push', sql`${workspaceFinds.createdAt} >= ${first.createdAt}`);
  if (waiting.length === 0) {
    logger.debug({ searchId }, 'No notification: the search has no new finds');
    return NOTHING;
  }
  await queueFor(tx, logger, devices, { ...search, kind: 'search' }, waiting, now);
  return { messages: 1, finds: waiting.length };
}

/** The notification for these finds of a search, or these tasks of a client, best first. Tasks are all listed. */
export function pushMessage(tag: string, from: Sender, told: readonly { id: string; title: string | null; summary: string; site: string; score: number }[]): PushMessage {
  const best = told[0]!;
  const title = shortened(best.title ?? best.summary, LONGEST_TEXT);
  const first = ordinaryLines(from.first);
  if (told.length === 1) return { title, body: [`${from.client ? 'Sales task · ' : ''}Score ${best.score} · ${best.site} · ${from.name}`, ...first].join('\n'), path: `/app/finds/${best.id}`, tag };
  if (from.client) return { title: `${told.length} sales tasks today: ${from.name}`, body: [...first, ...told.map((task, at) => `${at + 1}. ${shortened(titleOf(task), LISTED_TEXT)}`)].join('\n'), path: listPath(from), tag };
  return { title: `${told.length} new finds: ${from.name}`, body: `Best: ${title}`, path: listPath(from), tag };
}

const pushPayload = z.object({ notificationId: z.uuid(), deviceId: z.uuid() });
/** What a push service answers for a browser that takes no more notifications. */
const GONE = new Set([404, 410]);
/** How much of a push service's answer the logs keep. */
const LOGGED_ANSWER = 500;
/** An answer as the logs keep it. Some repeat the device's address, which is as good as a key to it, so anything as long as one is left out. */
const forLogs = (answer: string) => answer.replace(/[\w:%.~+=-]{20,}/g, '[…]').slice(0, LOGGED_ANSWER);

/** Posts one notification to a device's push service. Returns false when the service says the device takes no more. Throws, after logging, on any other refusal. */
async function post(logger: Logger, settings: PushSettings, device: typeof pushDevices.$inferSelect, message: PushMessage, signal: AbortSignal): Promise<boolean> {
  const { endpoint, p256dh, auth } = device;
  const service = new URL(endpoint).host;
  const { headers, body } = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(message), {
    vapidDetails: { subject: settings.contact, publicKey: settings.publicKey, privateKey: settings.privateKey },
    TTL: KEPT_SECONDS,
    urgency: 'high'
  });
  logger.debug({ deviceId: device.id, service }, 'Notification sent to the push service');
  let response: Response;
  try {
    response = await fetch(endpoint, { method: 'POST', headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])), body: new Uint8Array(body!), redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]) });
  } catch (err) {
    logger.warn({ deviceId: device.id, service, err }, 'Push service could not be reached');
    throw new Error(`The push service ${service} could not be reached`, { cause: err });
  }
  // Taken or not, whatever becomes of the rest of the answer.
  if (response.ok) return true;
  const { status } = response;
  await logRefusal(logger, response, { deviceId: device.id, service }, 'Push service refused a notification', forLogs);
  if (GONE.has(status)) return false;
  throw new Error(`The push service ${service} answered ${status}`);
}

/** The finds a notification tells of that its user has not seen, best first. */
function unseenFinds(db: Queryable, notificationId: string) {
  return db
    .select({ id: finds.id, site: finds.site, title: finds.title, summary: findScores.summary, score: findScores.intent })
    .from(notificationFinds)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, notificationFinds.workspaceId), eq(workspaceFinds.findId, notificationFinds.findId)))
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .where(and(toldBy(notificationId, 'push'), eq(workspaceFinds.status, 'new'), isNull(workspaceFinds.savedAt)))
    .orderBy(desc(findScores.intent), asc(finds.id));
}

/** Sends a notification to a device and records how that went. Returns false when the device takes no more. Throws, after logging, when it was not sent, so it is tried again. */
async function deliver(db: Database, settings: PushSettings, device: typeof pushDevices.$inferSelect, notificationId: string, message: PushMessage, { logger, now, signal }: Pick<JobContext, 'logger' | 'now' | 'signal'>): Promise<boolean> {
  const { id: deviceId } = device;
  const isDevice = eq(pushDevices.id, deviceId);
  let taken: boolean;
  try {
    taken = await post(logger, settings, device, message, signal);
  } catch (err) {
    logger.error({ err, notificationId, deviceId }, 'Notification not sent');
    // A worker that was told to stop cut it off itself, so nothing is wrong with the device.
    if (!signal.aborted) await db.update(pushDevices).set({ failedAt: now }).where(isDevice);
    throw err;
  }
  await db.update(pushDevices).set(taken ? { failedAt: null } : { endedAt: now }).where(isDevice);
  if (!taken) logger.warn({ notificationId, deviceId }, 'Device takes no more notifications; its user is told to turn them on again');
  return taken;
}

/** What a notification still tells of, how many finds or businesses that is, and whose it is, as the logs name it. */
interface Due {
  message: PushMessage;
  about: { finds: number; searchId?: string; clientId?: string; watchId?: string };
}

/** Forgets a notification that no device had yet, so what it told of can go in another. */
const forget = (db: Database, notificationId: string) => db.delete(notifications).where(and(eq(notifications.id, notificationId), isNull(notifications.sentAt)));

/** What a notification of a watch still tells of, or null when that is nothing. Its record then goes, so another watch can tell of its businesses. */
async function listingsDueOn(db: Database, logger: Logger, notificationId: string, watchId: string): Promise<Due | null> {
  const told = await toldListings(db, logger, notificationId, 'push');
  const watch = await watchOf(db, logger, watchId);
  if (watch && told.length > 0) return { message: listingsPush(notificationId, watch, told), about: { finds: told.length, watchId } };
  await forget(db, notificationId);
  return null;
}

/** What a notification of a search or client still tells of, or null when that is nothing. When its sender is gone, paused or turned off and no device had it yet, its record goes, so its finds can be told of later. */
async function findsDueOn(db: Database, logger: Logger, notificationId: string): Promise<Due | null> {
  const [row] = await db
    .select({ workspaceId: notifications.workspaceId, search: { id: searches.id, name: searches.name }, client: { id: clients.id, name: clients.name } })
    .from(notifications)
    .leftJoin(searches, and(eq(searches.id, notifications.searchId), notifying))
    .leftJoin(clients, and(eq(clients.id, notifications.clientId), eq(clients.notify, true)))
    .where(eq(notifications.id, notificationId));
  const { search, client } = row ?? {};
  const sender = search ?? client;
  if (!row || !sender) {
    await forget(db, notificationId);
    return null;
  }
  const told = await unseenFinds(db, notificationId);
  if (told.length === 0) return null;
  const first = search ? [] : await ordinaryFirst(db, logger, row.workspaceId, told.map(({ id }) => id));
  return { message: pushMessage(notificationId, { ...sender, client: !search, first }, told), about: { finds: told.length, searchId: search?.id, clientId: client?.id } };
}

/** What a notification still tells of, whoever sends it. */
async function dueOf(db: Database, logger: Logger, notificationId: string): Promise<Due | null> {
  const [row] = await db.select({ watchId: notifications.watchId }).from(notifications).where(eq(notifications.id, notificationId));
  return row?.watchId ? listingsDueOn(db, logger, notificationId, row.watchId) : findsDueOn(db, logger, notificationId);
}

/**
 * Sends one recorded notification to one device. It is dropped when the device was turned off, the search is paused or
 * notifies no more, or its user has seen every find in it. When no device had it yet and its search is paused, its record
 * goes too, so its finds are told of once the search runs again. A client's tasks and a watch's new listings go the same way.
 * A refusal is tried again: a notification that arrives twice shows once, by its tag.
 */
export async function sendPush(db: Database, settings: PushSettings, payload: unknown, context: Pick<JobContext, 'logger' | 'now' | 'signal'>): Promise<void> {
  const { logger, now } = context;
  const { notificationId, deviceId } = pushPayload.parse(payload);
  const due = await dueOf(db, logger, notificationId);
  const [device] = await db.select().from(pushDevices).where(and(eq(pushDevices.id, deviceId), isNull(pushDevices.endedAt)));
  if (!due || !device) {
    logger.info({ notificationId, deviceId, finds: due?.about.finds ?? 0 }, 'Notification dropped: its device, search, client or watch is gone, paused or turned off, or what it tells of was seen or came before it was turned on');
    return;
  }
  if (!(await deliver(db, settings, device, notificationId, due.message, context))) return;
  await db
    .update(notifications)
    .set({ attemptedAt: now, sentAt: now })
    .where(and(eq(notifications.id, notificationId), isNull(notifications.sentAt)));
  logger.info({ notificationId, deviceId, ...due.about }, 'Notification sent');
}
