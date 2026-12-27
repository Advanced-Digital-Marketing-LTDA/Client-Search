import { and, asc, eq, gte, isNotNull, isNull, lte, max, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { clients, memberships, notifications, searches, users } from '../db/schema.js';
import type { JobContext } from '../jobs/worker.js';
import { findsMessage } from '../mail/finds.js';
import { listingsMessage } from '../mail/listings.js';
import { MailNotSent, type Mailer } from '../mail/mailer.js';
import { DAY_MS } from '../search/window.js';
import { waitingFinds } from './record.js';
import { nextEmailAt } from './schedule.js';
import { queueMessage, sendMessage, type DueMessage, type SendOnce } from './send.js';
import { emailScheduleOf } from './settings.js';

/** The job that sends one email of new finds. */
export const EMAIL_JOB = 'alert-email';
/** The most finds emailed one by one at once; more, as a first run brings, go in one email. */
export const MOST_AT_ONCE = 5;

/** How long the list of searches says that an email could not be sent. */
const FAILURE_SHOWN_MS = 7 * DAY_MS;

export interface EmailSettings {
  mailer: Mailer;
  /** The address of the app, which the links in an email lead to. */
  origin: string;
}

/** What one search was told to send. */
export interface Queued {
  messages: number;
  finds: number;
}
export const NOTHING: Queued = { messages: 0, finds: 0 };

/** A search whose emails are on, and neither it nor they are paused. */
const emailing = and(isNotNull(searches.emailFrequency), isNull(searches.emailPausedAt), isNull(searches.pausedAt));

export const EMAILS: SendOnce = {
  channel: 'email',
  job: EMAIL_JOB,
  label: 'Email alert',
  taker: 'the mail server',
  dropped: 'its search, client or watch is gone, paused or emails no more, or what it tells of was hidden, marked or closed or came before its emails were turned on',
  wanted: or(emailing, eq(clients.email, true)),
  // Only the mailer can tell that nothing went out.
  notSent: err => err instanceof MailNotSent && !err.mayHaveArrived
};

/** Records the emails a due search owes its user, with their finds, and queues them. Counts nothing when another worker has the search or its email is not due any more. */
export async function queueEmails(tx: Queryable, logger: Logger, searchId: string, now: Date): Promise<Queued> {
  const [search] = await tx
    .select()
    .from(searches)
    .where(and(eq(searches.id, searchId), emailing, lte(searches.emailNextAt, now)))
    .for('update', { skipLocked: true });
  const schedule = search ? emailScheduleOf(search) : null;
  if (!search || schedule === null) {
    logger.debug({ searchId }, 'Email alert not queued: the search changed or another worker has it');
    return NOTHING;
  }
  await tx.update(searches).set({ emailNextAt: nextEmailAt(now, schedule) }).where(eq(searches.id, searchId));
  const waiting = await waitingFinds(tx, searchId, 'email');
  if (waiting.length === 0) {
    logger.debug({ searchId }, 'No email alert: the search has no new finds');
    return NOTHING;
  }
  const oneByOne = schedule.frequency === 'immediate' && waiting.length <= MOST_AT_ONCE;
  const emails = oneByOne ? waiting.map(find => [find]) : [waiting];
  for (const told of emails) await queueMessage(tx, logger, EMAILS, { ...search, kind: 'search' }, told, now);
  return { messages: emails.length, finds: waiting.length };
}

/** The searches whose email is due. */
export async function emailsDue(db: Queryable, now: Date): Promise<string[]> {
  const due = await db
    .select({ id: searches.id })
    .from(searches)
    .where(and(emailing, lte(searches.emailNextAt, now)))
    .orderBy(asc(searches.emailNextAt));
  return due.map(({ id }) => id);
}

/** The confirmed address of the user who owns a notification's workspace. */
async function ownersEmail(db: Queryable, { id, workspaceId }: DueMessage): Promise<string> {
  const [owner] = await db
    .select({ email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner'), isNotNull(users.emailVerifiedAt)));
  if (!owner) throw new Error(`Workspace ${workspaceId} has no owner with a confirmed address, so notification ${id} cannot be sent`);
  return owner.email;
}

/** Sends one recorded email of new finds to the workspace's owner. */
export async function sendAlert(db: Database, { mailer, origin }: EmailSettings, payload: unknown, context: Pick<JobContext, 'job' | 'logger' | 'now'>): Promise<void> {
  await sendMessage(db, EMAILS, payload, context, async message => {
    const from = message.watch ?? message.from;
    const { emailKey } = from;
    if (emailKey === null) throw new Error(`Search ${from.id} has no key for the links in its emails, so notification ${message.id} cannot be sent`);
    const to = await ownersEmail(db, message);
    const mail = message.watch ? listingsMessage({ to, origin, watch: { ...message.watch, emailKey } }, message.told) : findsMessage({ to, origin, from: { ...message.from, emailKey } }, message.told, context.now);
    return () => mailer.send(mail, message.watch ? 'new listings' : 'new finds');
  });
}

/** The searches, clients and watches of a workspace with an email that could not be sent in the last week, and when the newest failed. */
export async function failedEmails(db: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<Map<string, Date>> {
  const teller = sql<string | null>`coalesce(${notifications.searchId}, ${notifications.clientId}, ${notifications.watchId})`;
  const rows = await db
    .select({ id: teller, failedAt: max(notifications.failedAt) })
    .from(notifications)
    .where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.channel, 'email'), gte(notifications.failedAt, new Date(now.getTime() - FAILURE_SHOWN_MS))))
    .groupBy(teller);
  const failed = new Map(rows.flatMap(({ id, failedAt }) => (id !== null && failedAt !== null ? [[id, failedAt] as const] : [])));
  logger.debug({ workspaceId, failed: failed.size }, 'Failed email alerts read');
  return failed;
}
