import type { Bot } from '../alerts/telegram-bot.js';
import type { SearchStandIn } from './search-stand-in.js';

/** A bot token as @BotFather gives it, for tests. */
export const TEST_BOT_TOKEN = '123456:test_bot-token';
/** Where one method of the test bot is called at its stand-in. */
export const botPath = (method: string, path = '') => `${path}/bot${TEST_BOT_TOKEN}/${method}`;

export interface TestBot {
  bot: Bot;
  /** Sends the bot a message from a chat. */
  say: (text: string, chat: { id: number; type?: string }) => void;
  /** Opens the bot by a link's code and presses Start. */
  press: (code: string, chatId: number) => void;
  /** How many messages the bot was sent and has not confirmed. */
  unread: () => number;
  /** The messages the bot sent. */
  sent: () => Record<string, unknown>[];
}

/**
 * Has a local server answer as Telegram does for the test bot: it keeps what people send the bot until the bot asks for
 * what comes after it, gives at most `limit` at once, and takes the messages the bot sends.
 */
export function answerAsTelegram(service: SearchStandIn, path = ''): TestBot {
  let waiting: { update_id: number; message: unknown }[] = [];
  let last = 900_000;
  service.respond(botPath('getMe', path), () => ({ body: { ok: true, result: { id: 123_456, is_bot: true, first_name: 'Finds', username: 'finds_test_bot' } } }));
  service.respond(botPath('getUpdates', path), ({ body }) => {
    const { offset = 0, limit } = JSON.parse(body) as { offset?: number; limit: number };
    waiting = waiting.filter(({ update_id }) => update_id >= offset);
    return { body: { ok: true, result: waiting.slice(0, limit) } };
  });
  service.respond(botPath('sendMessage', path), () => ({ body: { ok: true, result: { message_id: 7 } } }));
  const say: TestBot['say'] = (text, { id, type = 'private' }) => {
    last += 1;
    waiting.push({ update_id: last, message: { message_id: last, date: 0, text, chat: { id, type } } });
  };
  return {
    bot: { endpoint: `${service.origin}${path}`, token: TEST_BOT_TOKEN },
    say,
    press: (code, id) => say(`/start ${code}`, { id }),
    unread: () => waiting.length,
    sent: () => service.received().filter(request => request.path === botPath('sendMessage', path)).map(({ body }) => JSON.parse(body) as Record<string, unknown>)
  };
}
