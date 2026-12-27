import { and, asc, eq, gte, isNotNull, isNull, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { mapWatches, workspaceBusinesses, workspaces } from '../db/schema.js';
import { EMAILS, NOTHING, type Queued } from './email.js';
import { waitingListings } from './listings.js';
import { devicesOf, queueFor } from './push.js';
import type { Teller } from './record.js';
import { queueMessage } from './send.js';
import { chatOfWorkspace, TELEGRAMS } from './telegram.js';

/** A watch that tells of its new listings and has no look going on, so each look makes one message on a channel. */
const telling = and(isNull(mapWatches.lookId), or(isNotNull(mapWatches.emailSince), isNotNull(mapWatches.notifySince)));

/** The watches that may have new listings to tell of. */
export async function listingsDue(db: Queryable): Promise<string[]> {
  const due = await db.select({ id: mapWatches.searchId }).from(mapWatches).where(telling).orderBy(asc(mapWatches.searchId));
  return due.map(({ id }) => id);
}

/** Queues what a watch has to tell of on one channel, and returns the new listings it does. */
type Channel = (tx: Queryable, logger: Logger, teller: Teller, now: Date) => Promise<readonly string[]>;

const byEmail: Channel = async (tx, logger, teller, now) => {
  const waiting = await waitingListings(tx, teller.id, 'email');
  if (waiting.length > 0) await queueMessage(tx, logger, EMAILS, teller, waiting, now);
  return waiting;
};

/** Tells the owner's devices of none that came before the first of them was turned on. */
const toDevices: Channel = async (tx, logger, teller, now) => {
  const devices = await devicesOf(tx, teller.workspaceId, now);
  const [first] = devices;
  if (!first) {
    logger.debug({ watchId: teller.id }, 'Notification not queued: no device of its owner takes any');
    return [];
  }
  const waiting = await waitingListings(tx, teller.id, 'push', gte(workspaceBusinesses.listedAt, first.createdAt));
  if (waiting.length > 0) await queueFor(tx, logger, devices, teller, waiting, now);
  return waiting;
};

/** Tells the owner's chat of none that came before it was connected. */
const toTelegram: Channel = async (tx, logger, teller, now) => {
  const chat = await chatOfWorkspace(tx, teller.workspaceId);
  if (!chat) {
    logger.debug({ watchId: teller.id }, 'Telegram alert not queued: its owner’s chat takes none');
    return [];
  }
  const waiting = await waitingListings(tx, teller.id, 'telegram', gte(workspaceBusinesses.listedAt, chat.createdAt));
  if (waiting.length > 0) await queueMessage(tx, logger, TELEGRAMS, teller, waiting, now);
  return waiting;
};

/** Records one message on each channel of the new listings of a watch that it did not tell of yet, and queues them. */
export async function queueListings(tx: Queryable, logger: Logger, searchId: string, now: Date): Promise<Queued> {
  // Before the watch, as everywhere: the messages recorded below need the workspace's row, which its deletion locks first.
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, tx.select({ id: mapWatches.workspaceId }).from(mapWatches).where(eq(mapWatches.searchId, searchId)))).for('key share');
  const [watch] = await tx.select({ workspaceId: mapWatches.workspaceId }).from(mapWatches).where(and(eq(mapWatches.searchId, searchId), telling)).for('update', { skipLocked: true });
  if (!watch) {
    logger.debug({ watchId: searchId }, 'New listings not told of: the watch changed or another worker has it');
    return NOTHING;
  }
  const teller: Teller = { id: searchId, workspaceId: watch.workspaceId, kind: 'watch' };
  const told: (readonly string[])[] = [];
  for (const queue of [byEmail, toDevices, toTelegram]) told.push(await queue(tx, logger, teller, now));
  const queued = { messages: told.filter(({ length }) => length > 0).length, finds: told.flat().length };
  logger.debug({ watchId: searchId, ...queued }, 'New listings of a watch gone through');
  return queued;
}
