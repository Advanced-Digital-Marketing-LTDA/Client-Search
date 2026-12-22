import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type Answer, type SearchStandIn } from '../testing/search-stand-in.js';
import { botPath, TEST_BOT_TOKEN } from '../testing/telegram.js';
import { callBot, TelegramRefused } from './telegram-bot.js';

let service: SearchStandIn;
beforeAll(async () => {
  service = await startSearchStandIn();
});
afterAll(() => service.close());

let logs: CapturedLogs;
beforeEach(() => {
  logs = captureLogs();
});
const call = (bot: { endpoint?: string; token?: string } = {}) => callBot(logs.logger, { endpoint: service.origin, token: TEST_BOT_TOKEN, ...bot }, 'sendMessage', { chat_id: 5, text: 'Hi' }, z.object({ message_id: z.int() }));
/** An address where nothing listens any more. */
async function goneAddress() {
  const gone = await startSearchStandIn();
  await gone.close();
  return gone.origin;
}
const refusalOf = async (run: Promise<unknown>) => {
  const err = await run.then(() => undefined, (thrown: unknown) => thrown);
  if (!(err instanceof TelegramRefused)) throw new Error('Telegram refused nothing', { cause: err });
  return err;
};
const calls = () => service.received().filter(request => request.path === botPath('sendMessage'));

describe('callBot', () => {
  it('posts the parameters to the bot’s own address and returns the result', async () => {
    service.answer(botPath('sendMessage'), { body: { ok: true, result: { message_id: 9, date: 1 } } });
    expect(await call()).toEqual({ message_id: 9 });
    const { method, headers, body } = calls().at(-1)!;
    expect([method, headers['content-type'], JSON.parse(body)]).toEqual(['POST', 'application/json', { chat_id: 5, text: 'Hi' }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Telegram request answered', method: 'sendMessage', status: 200 });
  });

  it.each<[string, Answer, { mayHaveArrived: boolean; status: number; description?: string }]>([
    ['a refusal, which says that nothing was sent', { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } }, { mayHaveArrived: false, status: 403, description: 'Forbidden: bot was blocked by the user' }],
    ['a refusal by a server of Telegram’s that broke, which may have sent it before', { status: 502, body: { ok: false, error_code: 502, description: 'Bad Gateway' } }, { mayHaveArrived: true, status: 502, description: 'Bad Gateway' }],
    ['an error that is not Telegram’s own', { status: 502, body: { error: 'bad gateway' } }, { mayHaveArrived: true, status: 502 }],
    ['an error page', { status: 502, body: '<html>' }, { mayHaveArrived: true, status: 502 }],
    ['an answer that breaks off', { cutBody: true }, { mayHaveArrived: true, status: 200 }],
    ['a redirect, which it does not follow', { status: 302, headers: { location: '/elsewhere' }, body: {} }, { mayHaveArrived: true, status: 302 }],
    ['a result that does not fit', { body: { ok: true, result: { message_id: 'nine' } } }, { mayHaveArrived: true, status: 200 }],
    ['a success that says it is not one', { body: { ok: false, result: { message_id: 9 } } }, { mayHaveArrived: true, status: 200 }]
  ])('fails on %s', async (_what, answer, expected) => {
    service.answer(botPath('sendMessage'), answer);
    const { mayHaveArrived, status, description, message } = await refusalOf(call());
    expect({ mayHaveArrived, status, description }).toEqual({ description: undefined, ...expected });
    if (expected.description) expect(message).not.toContain(expected.description);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, method: 'sendMessage', status: expected.status });
  });

  it('knows that nothing was sent when no connection was made, and that it may have been when one broke', async () => {
    const gone = await goneAddress();
    // Refused at one address, refused at each address of a name, and a name that has none.
    for (const endpoint of [gone, gone.replace('127.0.0.1', 'localhost'), 'http://nowhere.invalid']) expect(await refusalOf(call({ endpoint })), endpoint).toMatchObject({ mayHaveArrived: false, status: undefined });
    const breaking = await startSearchStandIn();
    breaking.answer(botPath('sendMessage'), { delayMs: 60_000 });
    const broken = refusalOf(call({ endpoint: breaking.origin }));
    await expect.poll(breaking.received).toHaveLength(1);
    await breaking.close();
    expect(await broken).toMatchObject({ mayHaveArrived: true, status: undefined });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Telegram could not be reached' });
  });

  it.each(['', 'token', '12:a/../../b', '12:a?b', '12:', 'x12:abc', '12:abc\n'])('sends nothing for a token no bot has: %j', async token => {
    const before = service.received().length;
    expect(await refusalOf(call({ token }))).toMatchObject({ mayHaveArrived: false, status: 401 });
    expect(service.received()).toHaveLength(before);
  });

  it('never logs what an answer that cannot be read says', async () => {
    service.answer(botPath('sendMessage'), { body: 'secret words' });
    const err = await refusalOf(call());
    logs.logger.error({ err }, 'Failed');
    expect(logs.raw()).toContain('not JSON');
    expect(logs.raw()).not.toContain('secret');
  });

  it('never logs the token, whatever goes wrong', async () => {
    for (const answer of [{ body: { ok: true, result: {} } }, { status: 401, body: { ok: false, description: 'Unauthorized' } }, { status: 500, body: 'broken' }]) {
      service.answer(botPath('sendMessage'), answer);
      await refusalOf(call());
    }
    await refusalOf(call({ endpoint: await goneAddress() }));
    expect(logs.raw()).not.toContain('test_bot-token');
  });
});
