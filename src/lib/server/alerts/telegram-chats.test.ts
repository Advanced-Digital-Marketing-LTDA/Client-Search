import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../auth/tokens.js';
import { telegramChats, telegramLinks } from '../db/schema.js';
import { newOwner } from '../testing/alerts.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsTelegram, botPath, type TestBot } from '../testing/telegram.js';
import { addressOf, chatOf, LINK_MINUTES, linkWaits, newLink, removeChat, takeStarts } from './telegram-chats.js';

const { db, pool } = appConnection();
let service: SearchStandIn;
let telegram: TestBot;
beforeEach(async () => {
  service = await startSearchStandIn();
  telegram = answerAsTelegram(service);
  return () => service.close();
});
afterAll(() => pool.end());

const NOW = new Date('2026-12-22T12:00:00.000Z');
const minutesOn = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const quiet = () => captureLogs().logger;
const newUser = async () => (await newOwner(db)).userId;
const linkFor = (userId: string, now = NOW) => newLink(db, quiet(), telegram.bot, userId, now);
const read = (now = NOW, logger = quiet()) => takeStarts(db, logger, telegram.bot, now);
const chatIdOf = async (userId: string) => (await db.select({ chatId: telegramChats.chatId }).from(telegramChats).where(eq(telegramChats.userId, userId)))[0]?.chatId;

describe('connecting a chat', () => {
  it('connects the chat that pressed Start by a user’s link, once', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const link = await linkFor(user);
    expect(addressOf(link)).toBe(`https://t.me/finds_test_bot?start=${link.code}`);
    expect(await linkWaits(db, quiet(), user, link.code, NOW)).toBe(true);
    expect(await linkWaits(db, quiet(), other, link.code, NOW)).toBe(false);
    const chat = 2 ** 52 - 1;
    telegram.press(link.code, chat);
    telegram.press(link.code, 666);
    const logs = captureLogs();
    await read(minutesOn(1), logs.logger);
    expect(await chatOf(db, quiet(), user)).toEqual({ createdAt: minutesOn(1), failedAt: null, endedAt: null });
    expect([await chatIdOf(user), await chatOf(db, quiet(), other)]).toEqual([chat, null]);
    expect(await linkWaits(db, quiet(), user, link.code, minutesOn(1))).toBe(false);
    expect(telegram.unread()).toBe(0);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Messages to the Telegram bot read', updates: 2, connected: 1 }));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Telegram chat not connected: its link was used, replaced or is over' }));
    expect(logs.raw()).not.toMatch(new RegExp(`${link.code}|${chat}`));
  });

  it('keeps only a hash of the code, and only the newest link of a user works', async () => {
    const user = await newUser();
    const [first, second] = [await linkFor(user), await linkFor(user)];
    expect(await db.select().from(telegramLinks).where(eq(telegramLinks.userId, user))).toEqual([{ id: hashToken(second.code), userId: user, expiresAt: minutesOn(LINK_MINUTES) }]);
    telegram.press(first.code, 1);
    await read();
    expect(await chatOf(db, quiet(), user)).toBeNull();
    telegram.press(second.code, 2);
    await read();
    expect(await chatIdOf(user)).toBe(2);
  });

  it('works until it is over, and not from then on', async () => {
    for (const [now, works] of [[new Date(minutesOn(LINK_MINUTES).getTime() - 1), true], [minutesOn(LINK_MINUTES), false]] as const) {
      const user = await newUser();
      const { code } = await linkFor(user);
      expect(await linkWaits(db, quiet(), user, code, now)).toBe(works);
      telegram.press(code, 3);
      await read(now);
      expect(await chatIdOf(user)).toBe(works ? 3 : undefined);
    }
  });

  it('starts anew when a chat that ended connects again', async () => {
    const user = await newUser();
    await db.insert(telegramChats).values({ userId: user, chatId: 4, createdAt: NOW, failedAt: NOW, endedAt: NOW });
    const { code } = await linkFor(user);
    telegram.press(code, 5);
    await read(minutesOn(2));
    expect(await db.select().from(telegramChats).where(eq(telegramChats.userId, user))).toEqual([{ userId: user, chatId: 5, createdAt: minutesOn(2), failedAt: null, endedAt: null }]);
  });

  it('takes a code only from a chat with one person, and only as pressing Start sends it', async () => {
    const user = await newUser();
    const { code } = await linkFor(user);
    telegram.say(`/start ${code}`, { id: -9, type: 'group' });
    for (const text of [code, `/start  ${code}`, `/start ${code} now`, `say /start ${code}`, `/start ${code.slice(1)}`, `/start@finds_test_bot ${code}`]) telegram.say(text, { id: 9 });
    await read();
    expect(await chatOf(db, quiet(), user)).toBeNull();
    expect(telegram.unread()).toBe(0);
  });

  it('finds every Start among any other messages, however many wait', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat({ max: 130 }), { minLength: 1, maxLength: 3 }), async before => {
        const users = await Promise.all(before.map(newUser));
        for (const [at, user] of users.entries()) {
          for (let count = 0; count < before[at]!; count += 1) telegram.say('hello', { id: count + 1 });
          telegram.press((await linkFor(user)).code, 1_000 + at);
        }
        await read();
        expect(await Promise.all(users.map(chatIdOf))).toEqual(users.map((_user, at) => 1_000 + at));
        expect(telegram.unread()).toBe(0);
      }),
      { numRuns: 15 }
    );
  }, 30_000);

  it('stops reading a flood of messages, says so, and goes on from there the next time', async () => {
    const user = await newUser();
    const { code } = await linkFor(user);
    for (let count = 0; count < 2_000; count += 1) telegram.say('spam', { id: 1 });
    telegram.press(code, 8);
    const logs = captureLogs();
    await read(NOW, logs.logger);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Messages to the Telegram bot left for the next time' });
    expect(await chatOf(db, quiet(), user)).toBeNull();
    await read();
    expect(await chatIdOf(user)).toBe(8);
  });

  it('reads the same messages again after Telegram failed to give them', async () => {
    const user = await newUser();
    const { code } = await linkFor(user);
    telegram.press(code, 11);
    service.answer(botPath('getUpdates'), { status: 500, body: 'broken' });
    await expect(read()).rejects.toThrow('could not be read');
    expect(telegram.unread()).toBe(1);
    await read();
    expect(await chatIdOf(user)).toBe(11);
  });
});

describe('removeChat', () => {
  it('disconnects only the user’s own chat', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await db.insert(telegramChats).values([{ userId: user, chatId: 1 }, { userId: other, chatId: 2 }]);
    expect(await removeChat(db, quiet(), user)).toBe(true);
    expect(await removeChat(db, quiet(), user)).toBe(false);
    expect([await chatIdOf(user), await chatIdOf(other)]).toEqual([undefined, 2]);
  });
});
