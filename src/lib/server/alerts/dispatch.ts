import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { EMAILS, emailsDue, queueEmails, type EmailSettings, type Queued } from './email.js';
import { pushesDue, queuePush, type PushSettings } from './push.js';
import { tellerId, type AlertChannel, type Teller } from './record.js';
import { pickTasks, tasksDue } from './tasks.js';
import { recordFailed } from './send.js';
import { queueTelegram, TELEGRAMS, telegramsDue } from './telegram.js';
import type { TelegramSettings } from './telegram-chats.js';
import { listingsDue, queueListings } from './watches.js';

/** What the worker needs to send alerts on every channel. */
export interface AlertSettings extends EmailSettings {
  push: PushSettings;
  telegram: TelegramSettings;
}

/** What was queued for the searches that were due on a channel, for the clients whose tasks were, or for the watches. */
interface Dispatched extends Queued {
  due: number;
  failures: unknown[];
}

/** What is dispatched: a channel of the searches, the clients' tasks, or the watches' new listings, and what it is dispatched for. */
const TELLERS = { email: 'search', push: 'search', telegram: 'search', tasks: 'client', listings: 'watch' } as const satisfies Record<AlertChannel | 'tasks' | 'listings', Teller['kind']>;

/** Queues what each search owes on a channel, picks and queues each client's tasks, or queues each watch's new listings. One that fails does not stop the others; its error is logged and returned. */
async function queueEach(db: Queryable, logger: Logger, now: Date, channel: keyof typeof TELLERS, ids: readonly string[], queue: (tx: Queryable, logger: Logger, id: string, now: Date) => Promise<Queued>): Promise<Dispatched> {
  const total: Dispatched = { due: ids.length, messages: 0, finds: 0, failures: [] };
  for (const id of ids) {
    try {
      const { messages, finds } = await db.transaction(tx => queue(tx, logger, id, now));
      total.messages += messages;
      total.finds += finds;
    } catch (err) {
      logger.error({ ...tellerId({ id, kind: TELLERS[channel] }), channel, err }, 'Alert could not be queued');
      total.failures.push(err);
    }
  }
  return total;
}

/** Queues the emails of every search whose email is due, after recording those queued before that failed for good. */
async function dispatchEmails(db: Queryable, logger: Logger, now: Date): Promise<Dispatched> {
  await recordFailed(db, logger, EMAILS, now);
  return queueEach(db, logger, now, 'email', await emailsDue(db, now), queueEmails);
}

/** Queues a notification for every search that has finds its owner's devices were not told of. */
export const dispatchPushes = async (db: Queryable, logger: Logger, now: Date): Promise<Dispatched> => queueEach(db, logger, now, 'push', await pushesDue(db, now), queuePush);

/** Queues a message for every search that has finds its owner's chat was not told of, after recording those queued before that failed for good. */
export async function dispatchTelegrams(db: Queryable, logger: Logger, now: Date): Promise<Dispatched> {
  await recordFailed(db, logger, TELEGRAMS, now);
  return queueEach(db, logger, now, 'telegram', await telegramsDue(db), queueTelegram);
}

/** Picks the day's tasks of every client whose hour has come and queues the messages of them. */
export const dispatchTasks = async (db: Queryable, logger: Logger, now: Date): Promise<Dispatched> => queueEach(db, logger, now, 'tasks', await tasksDue(db, now), pickTasks);

/** Queues the messages of every watch that has new listings its user was not told of. */
export const dispatchListings = async (db: Queryable, logger: Logger, now: Date): Promise<Dispatched> => queueEach(db, logger, now, 'listings', await listingsDue(db), queueListings);

export interface AlertCounts {
  /** The searches whose email was due. */
  due: number;
  emails: number;
  /** The notifications for a workspace's devices. */
  pushes: number;
  telegrams: number;
  /** The finds told of as a search's, counted once for each channel. */
  finds: number;
  /** The clients whose tasks were due, and the finds picked for them. */
  clients: number;
  tasks: number;
  /** The new listings told of, counted once for each channel. */
  listings: number;
}

/** Queues the alerts of every channel. The errors of the searches, clients and watches that failed are thrown together at the end. */
export async function dispatchAlerts(db: Queryable, logger: Logger, now: Date): Promise<AlertCounts> {
  const emails = await dispatchEmails(db, logger, now);
  const pushes = await dispatchPushes(db, logger, now);
  const telegrams = await dispatchTelegrams(db, logger, now);
  const tasks = await dispatchTasks(db, logger, now);
  const listings = await dispatchListings(db, logger, now);
  const counts = { due: emails.due, emails: emails.messages, pushes: pushes.messages, telegrams: telegrams.messages, finds: emails.finds + pushes.finds + telegrams.finds, clients: tasks.due, tasks: tasks.finds, listings: listings.finds };
  const failures = [...emails.failures, ...pushes.failures, ...telegrams.failures, ...tasks.failures, ...listings.failures];
  logger.debug({ ...counts, failed: failures.length }, 'Alerts dispatched');
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} of ${emails.due + pushes.due + telegrams.due + tasks.due + listings.due} alerts could not be queued`);
  return counts;
}
