import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ordinaryLines } from '../../tasks.js';
import { shortened } from '../../text.js';
import type { Queryable } from '../db/client.js';
import { clients, memberships, searches, telegramChats, workspaceFinds } from '../db/schema.js';
import type { JobContext } from '../jobs/worker.js';
import { listLink, pageLink, titleOf } from '../mail/finds.js';
import { NOTHING, type Queued } from './email.js';
import { notifying, notifyingSearch } from './push.js';
import { listingsText } from './listings.js';
import { waitingFinds, type Teller } from './record.js';
import { queueMessage, sendMessage, type DueFinds, type Recorded, type Sender, type SendOnce } from './send.js';
import { callBot, TelegramRefused } from './telegram-bot.js';
import { botOf, type TelegramSettings } from './telegram-chats.js';

/** The job that sends one message to a chat. */
export const TELEGRAM_JOB = 'alert-telegram';
/** The most new finds one message lists; the rest are in the inbox. A client's tasks of a day are few enough to list them all. */
export const LISTED_FINDS = 5;
/** The longest site a list shows. */
const LISTED_SITE = 100;
/** The longest title of a listed find, half of it in a longer list of tasks, and the longest title or summary of a find alone, so a message stays within the 4,096 characters Telegram takes. */
const LISTED_TITLE = 120;
const LONGEST_TEXT = 500;

/** The chats that take messages, by the workspace their users own. */
const liveChats = (db: Queryable) =>
  db
    .select({ userId: telegramChats.userId, chatId: telegramChats.chatId, workspaceId: memberships.workspaceId, createdAt: telegramChats.createdAt })
    .from(telegramChats)
    .innerJoin(memberships, and(eq(memberships.userId, telegramChats.userId), eq(memberships.role, 'owner')))
    .where(isNull(telegramChats.endedAt))
    .as('live_chats');

type LiveChat = Awaited<ReturnType<typeof chatOfWorkspace>>;
export const chatOfWorkspace = async (db: Queryable, workspaceId: string) => {
  const live = liveChats(db);
  return (await db.select().from(live).where(eq(live.workspaceId, workspaceId)))[0];
};
/** The chat a recorded message is for: that of its workspace's owner, unless they connected it after the message was made. */
const chatFor = async (db: Queryable, { workspaceId, createdAt }: Recorded) => {
  const chat = await chatOfWorkspace(db, workspaceId);
  return chat && chat.createdAt <= createdAt ? chat : null;
};

/** Notes on a user's chat how a message to it went, unless they connected one since. */
const mark = (db: Queryable, { userId, chatId, createdAt }: NonNullable<LiveChat>, fields: { failedAt?: Date | null; endedAt?: Date }) =>
  db
    .update(telegramChats)
    .set(fields)
    .where(and(eq(telegramChats.userId, userId), eq(telegramChats.chatId, chatId), eq(telegramChats.createdAt, createdAt)));

export const TELEGRAMS: SendOnce = {
  channel: 'telegram',
  job: TELEGRAM_JOB,
  label: 'Telegram alert',
  taker: 'Telegram',
  dropped: 'its search, client or watch is gone, paused or notifies no more, its user’s chat is gone, or what it tells of was hidden, marked or closed or came before it notified',
  wanted: or(notifying, eq(clients.notify, true)),
  notSent: err => err instanceof TelegramRefused && !err.mayHaveArrived,
  gaveUp: async (db, message, now) => {
    const chat = await chatFor(db, message);
    if (chat) await mark(db, chat, { failedAt: now });
  }
};

/** The searches that notify, of owners with a chat. */
export async function telegramsDue(db: Queryable): Promise<string[]> {
  const live = liveChats(db);
  const due = await db.select({ id: searches.id }).from(searches).innerJoin(live, eq(live.workspaceId, searches.workspaceId)).where(notifying).orderBy(asc(searches.id));
  return due.map(({ id }) => id);
}

/** Queues a message of a client's tasks for the owner's chat, and returns how many messages: none when they have no chat. */
export async function queueTaskTelegram(tx: Queryable, logger: Logger, client: Teller, findIds: readonly string[], now: Date): Promise<number> {
  if (!(await chatOfWorkspace(tx, client.workspaceId))) {
    logger.debug({ clientId: client.id }, 'Telegram alert not queued: its owner’s chat takes none');
    return 0;
  }
  await queueMessage(tx, logger, TELEGRAMS, client, findIds, now);
  return 1;
}

/** Records one message of a search's waiting finds and queues it. It tells of no find that came before the chat was connected. */
export async function queueTelegram(tx: Queryable, logger: Logger, searchId: string, now: Date): Promise<Queued> {
  const search = await notifyingSearch(tx, searchId);
  if (!search) {
    logger.debug({ searchId }, 'Telegram alert not queued: the search changed or another worker has it');
    return NOTHING;
  }
  const chat = await chatOfWorkspace(tx, search.workspaceId);
  if (!chat) {
    logger.debug({ searchId }, 'Telegram alert not queued: its owner’s chat takes none');
    return NOTHING;
  }
  const waiting = await waitingFinds(tx, searchId, 'telegram', sql`${workspaceFinds.createdAt} >= ${chat.createdAt}`);
  if (waiting.length === 0) {
    logger.debug({ searchId }, 'No Telegram alert: the search has no new finds');
    return NOTHING;
  }
  await queueMessage(tx, logger, TELEGRAMS, { ...search, kind: 'search' }, waiting, now);
  return { messages: 1, finds: waiting.length };
}

type Told = DueFinds['told'][number];

/** A message of one find: its title, what it wants, how it scores and its page. */
function textOfOne(origin: string, from: Sender, find: Told): string {
  const summary = find.title === null ? [] : [shortened(find.summary, LONGEST_TEXT)];
  return [shortened(titleOf(find), LONGEST_TEXT), ...summary, `${from.client ? 'Sales task · ' : ''}Score ${find.score} · ${find.site} · ${from.name}`, ...ordinaryLines(from.first), pageLink(origin, find)].join('\n\n');
}

/** A message of several finds: as many as fit it, or all of a client's tasks, and where the app lists the rest. */
function textOfList(origin: string, from: Sender, told: readonly Told[]): string {
  const listed = from.client ? told : told.slice(0, LISTED_FINDS);
  const titleLength = listed.length > LISTED_FINDS ? LISTED_TITLE / 2 : LISTED_TITLE;
  const more = told.length - listed.length;
  const all = from.client ? 'All its tasks' : 'All its finds';
  const rest = more > 0 ? `The other ${more}` : all;
  return [from.client ? `${told.length} sales tasks today: ${from.name}` : `${told.length} new finds: ${from.name}`, ...ordinaryLines(from.first), ...listed.map(find => `${shortened(titleOf(find), titleLength)}\nScore ${find.score} · ${shortened(find.site, LISTED_SITE)}\n${pageLink(origin, find)}`), `${rest}: ${listLink(origin, from)}`].join('\n\n');
}

/** The message for these finds of a search, or these tasks of a client, best first, as plain text. */
export function telegramText(origin: string, from: Sender, told: DueFinds['told']): string {
  const [best, ...others] = told;
  if (!best) throw new Error('A Telegram message needs at least one find');
  return others.length === 0 ? textOfOne(origin, from, best) : textOfList(origin, from, told);
}

/** Whether a refusal says that a chat takes no more messages of the bot: its user blocked it or left Telegram, or the bot was changed. */
const isGone = (err: unknown): boolean => err instanceof TelegramRefused && !err.mayHaveArrived && (err.status === 403 || (err.status === 400 && /chat not found/i.test(err.description ?? '')));

/** Sends one recorded message to the chat of the workspace's owner, unless they connected it after the message was made. */
export async function sendTelegram(db: Queryable, settings: TelegramSettings, origin: string, payload: unknown, context: Pick<JobContext, 'job' | 'logger' | 'now'>): Promise<void> {
  const { logger, now } = context;
  let arrivedAt: LiveChat | undefined;
  await sendMessage(db, TELEGRAMS, payload, context, async message => {
    const { id: notificationId, workspaceId } = message;
    const chat = await chatFor(db, message);
    if (!chat) return null;
    /** Shows the user that a message did not come. The queue tries it again, which drops it when their chat is gone. */
    const failing = async <Result>(work: () => Promise<Result>): Promise<Result> => {
      try {
        return await work();
      } catch (err) {
        const gone = isGone(err);
        logger.warn({ err, notificationId, userId: chat.userId, gone }, 'Telegram alert did not come, which its user is told');
        try {
          await mark(db, chat, gone ? { endedAt: now } : { failedAt: now });
        } catch (markErr) {
          // What Telegram answered decides whether the message is sent again, so that error goes on.
          logger.error({ err: markErr, notificationId, userId: chat.userId }, 'Telegram chat not marked, so its user is not told');
        }
        throw err;
      }
    };
    const bot = await failing(async () => {
      const found = await botOf(db, logger, settings, workspaceId);
      if (!found) throw new Error(`Workspace ${workspaceId} has no Telegram bot, so notification ${notificationId} cannot be sent`);
      return found;
    });
    const text = message.watch ? listingsText(origin, message.watch, message.told) : telegramText(origin, message.from, message.told);
    return async () => {
      await failing(() => callBot(logger, bot, 'sendMessage', { chat_id: chat.chatId, text, link_preview_options: { is_disabled: true } }, z.looseObject({ message_id: z.int() })));
      arrivedAt = chat;
    };
  });
  // Only once the message is recorded as sent, so an error here never makes it look as if it had not come.
  if (arrivedAt) await mark(db, arrivedAt, { failedAt: null });
}
