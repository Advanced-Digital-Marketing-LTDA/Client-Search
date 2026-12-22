import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { EMAILS, emailsDue, queueEmails, type EmailSettings, type Queued } from './email.js';
import { pushesDue, queuePush, type PushSettings } from './push.js';
import type { AlertChannel } from './record.js';
import { recordFailed } from './send.js';

/** What the worker needs to send alerts on every channel. */
export interface AlertSettings extends EmailSettings {
  push: PushSettings;
}

/** What one channel queued for the searches that were due on it. */
interface Dispatched extends Queued {
  due: number;
  failures: unknown[];
}

/** Queues what each search owes on a channel. One search that fails does not stop the others; its error is logged and returned. */
async function queueEach(db: Database, logger: Logger, now: Date, channel: AlertChannel, searchIds: readonly string[], queue: (tx: Queryable, logger: Logger, searchId: string, now: Date) => Promise<Queued>): Promise<Dispatched> {
  const total: Dispatched = { due: searchIds.length, messages: 0, finds: 0, failures: [] };
  for (const searchId of searchIds) {
    try {
      const { messages, finds } = await db.transaction(tx => queue(tx, logger, searchId, now));
      total.messages += messages;
      total.finds += finds;
    } catch (err) {
      logger.error({ searchId, channel, err }, 'Alert could not be queued');
      total.failures.push(err);
    }
  }
  return total;
}

/** Queues the emails of every search whose email is due, after recording those queued before that failed for good. */
async function dispatchEmails(db: Database, logger: Logger, now: Date): Promise<Dispatched> {
  await recordFailed(db, logger, EMAILS, now);
  return queueEach(db, logger, now, 'email', await emailsDue(db, now), queueEmails);
}

/** Queues a notification for every search that has finds its owner's devices were not told of. */
export const dispatchPushes = async (db: Database, logger: Logger, now: Date): Promise<Dispatched> => queueEach(db, logger, now, 'push', await pushesDue(db, now), queuePush);

export interface AlertCounts {
  /** The searches whose email was due. */
  due: number;
  emails: number;
  /** The notifications for a workspace's devices. */
  pushes: number;
  /** The finds told of, counted once for each channel. */
  finds: number;
}

/** Queues the alerts of every channel. The errors of the searches that failed are thrown together at the end. */
export async function dispatchAlerts(db: Database, logger: Logger, now: Date): Promise<AlertCounts> {
  const emails = await dispatchEmails(db, logger, now);
  const pushes = await dispatchPushes(db, logger, now);
  const counts = { due: emails.due, emails: emails.messages, pushes: pushes.messages, finds: emails.finds + pushes.finds };
  const failures = [...emails.failures, ...pushes.failures];
  logger.debug({ ...counts, failed: failures.length }, 'Alerts dispatched');
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} of ${emails.due + pushes.due} alerts could not be queued`);
  return counts;
}
