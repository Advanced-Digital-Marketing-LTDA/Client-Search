import { and, eq, gt } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { hashToken, newToken } from '../auth/tokens.js';
import type { Queryable } from '../db/client.js';
import { telegramChats, telegramLinks } from '../db/schema.js';
import { resolveProviderKey, type KeySettings } from '../providers/keys.js';
import { callBot, type Bot } from './telegram-bot.js';

export interface TelegramSettings {
  /** Where the bots' requests go. */
  endpoint: string;
  keys: KeySettings;
}

/** How long a link that connects a chat works. */
export const LINK_MINUTES = 15;
/** The most messages to a bot that Telegram gives at once. */
const MOST_UPDATES = 100;
/** How often at most the bot's messages are read in one go, so a flood of them ends. */
const MOST_READS = 20;

/** The bot that sends a workspace's alerts: the app's own on the hosted service, its own on a self-hosted server. Null when there is none. */
export async function botOf(db: Queryable, logger: Logger, { endpoint, keys }: TelegramSettings, workspaceId: string): Promise<Bot | null> {
  const token = (await resolveProviderKey(db, logger, keys, workspaceId, 'telegram'))?.credentials.botToken;
  return token === undefined ? null : { endpoint, token };
}

const UNKNOWN_LINK = 'That link could not be read. Connect Telegram again.';
/** A bot's name and the code that connects one user's chat with it. */
export const telegramLink = z.object({ bot: z.string().regex(/^\w{1,64}$/, UNKNOWN_LINK), code: z.string().regex(/^[\w-]{43}$/, UNKNOWN_LINK) });
export type TelegramLink = z.infer<typeof telegramLink>;

/** The address that opens the bot in Telegram, where pressing Start sends it the code. */
export function addressOf({ bot, code }: TelegramLink): string {
  const url = new URL(bot, 'https://t.me/');
  url.searchParams.set('start', code);
  return url.toString();
}

/** Makes a link that connects the user's chat with the bot, in place of any they had. */
export async function newLink(db: Queryable, logger: Logger, bot: Bot, userId: string, now: Date): Promise<TelegramLink> {
  const { username } = await callBot(logger, bot, 'getMe', {}, z.object({ username: telegramLink.shape.bot }));
  const code = newToken();
  const link = { id: hashToken(code), expiresAt: new Date(now.getTime() + LINK_MINUTES * 60_000) };
  await db.insert(telegramLinks).values({ userId, ...link }).onConflictDoUpdate({ target: telegramLinks.userId, set: link });
  logger.debug({ userId }, 'Telegram link made');
  return { bot: username, code };
}

const working = (code: string, now: Date) => and(eq(telegramLinks.id, hashToken(code)), gt(telegramLinks.expiresAt, now));

/** Whether a user's link was neither used nor is over. */
export async function linkWaits(db: Queryable, logger: Logger, userId: string, code: string, now: Date): Promise<boolean> {
  const waits = (await db.select({ id: telegramLinks.id }).from(telegramLinks).where(and(eq(telegramLinks.userId, userId), working(code, now)))).length > 0;
  logger.debug({ userId, waits }, 'Telegram link looked up');
  return waits;
}

/** What Telegram sends a bot when someone opens it by a link and presses Start. Only a chat with one person counts. */
const start = z.object({ message: z.object({ text: z.string().regex(/^\/start [\w-]{43}$/), chat: z.object({ id: z.int(), type: z.literal('private') }) }) });

/** Connects the chat a message came from to the user whose link it holds. Returns whether it held one that works. */
async function connectChat(db: Queryable, logger: Logger, update: unknown, now: Date): Promise<boolean> {
  const started = start.safeParse(update);
  if (!started.success) return false;
  const { text, chat } = started.data.message;
  return await db.transaction(async tx => {
    const [link] = await tx.delete(telegramLinks).where(working(text.slice('/start '.length), now)).returning({ userId: telegramLinks.userId });
    if (!link) {
      logger.warn('Telegram chat not connected: its link was used, replaced or is over');
      return false;
    }
    const connected = { chatId: chat.id, createdAt: now, failedAt: null, endedAt: null };
    await tx.insert(telegramChats).values({ ...link, ...connected }).onConflictDoUpdate({ target: telegramChats.userId, set: connected });
    logger.info(link, 'Telegram chat connected');
    return true;
  });
}

/**
 * Reads what was sent to a bot since the last time and connects the chats of everyone who pressed Start by a link that
 * works. Nothing else in it is kept. Asking for what comes next tells Telegram that the rest was read, so what was read
 * when something fails comes again.
 */
export async function takeStarts(db: Queryable, logger: Logger, bot: Bot, now: Date): Promise<void> {
  let offset: number | undefined;
  for (let read = 0; read < MOST_READS; read += 1) {
    const updates = await callBot(logger, bot, 'getUpdates', { offset, limit: MOST_UPDATES, timeout: 0, allowed_updates: ['message'] }, z.array(z.looseObject({ update_id: z.int() })));
    if (updates.length === 0) return;
    let connected = 0;
    for (const update of updates) if (await connectChat(db, logger, update, now)) connected += 1;
    logger.debug({ updates: updates.length, connected }, 'Messages to the Telegram bot read');
    offset = Math.max(...updates.map(({ update_id }) => update_id)) + 1;
  }
  logger.warn({ reads: MOST_READS }, 'Messages to the Telegram bot left for the next time');
}

/** The user's chat with the bot, without its number, or null when they connected none. */
export async function chatOf(db: Queryable, logger: Logger, userId: string) {
  const [chat] = await db.select({ createdAt: telegramChats.createdAt, failedAt: telegramChats.failedAt, endedAt: telegramChats.endedAt }).from(telegramChats).where(eq(telegramChats.userId, userId));
  logger.debug({ userId, connected: chat !== undefined }, 'Telegram chat read');
  return chat ?? null;
}

/** Sends no more to the user's chat, and ends a link they have not used, which would connect it again. Returns false when they had connected none. */
export async function removeChat(db: Queryable, logger: Logger, userId: string): Promise<boolean> {
  // The link goes first, the order connecting a chat takes, so the two cannot deadlock.
  const removed = await db.transaction(async tx => {
    await tx.delete(telegramLinks).where(eq(telegramLinks.userId, userId));
    return (await tx.delete(telegramChats).where(eq(telegramChats.userId, userId)).returning({ userId: telegramChats.userId })).length > 0;
  });
  logger.info({ userId, removed }, 'Telegram chat disconnected');
  return removed;
}
