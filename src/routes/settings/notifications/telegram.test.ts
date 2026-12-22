import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memberships, telegramChats, telegramLinks } from '#lib/server/db/schema.js';
import { LINK_MINUTES } from '#lib/server/alerts/telegram-chats.js';
import { LIMITS } from '#lib/server/limits.js';
import { saveProviderKey } from '#lib/server/providers/keys.js';
import { newOwner, type Owned } from '#lib/server/testing/alerts.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type Answer, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { answerAsTelegram, botPath, TEST_BOT_TOKEN, type TestBot } from '#lib/server/testing/telegram.js';
import { outcomeOf, startWebApp, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
let service: SearchStandIn;
let telegram: TestBot;
beforeAll(async () => {
  service = await startSearchStandIn();
  telegram = answerAsTelegram(service);
  app = await startWebApp({ DEPLOYMENT_MODE: 'self-hosted', PERPLEXITY_API_KEY: undefined }, { telegram: service.origin });
});
afterAll(async () => {
  await app.close();
  await service.close();
});

type Run = (event: never) => unknown;
/** An owner on a self-hosted server, who saved the token of their own bot unless told otherwise. */
async function owner(token: string | null = TEST_BOT_TOKEN, sealKey = TEST_PROVIDER_KEY_ENCRYPTION_KEY) {
  const user = await newOwner(app.connection.db);
  if (token !== null) await saveProviderKey(app.connection.db, captureLogs().logger, sealKey, user.workspaceId, 'telegram', { botToken: token }, new Date());
  return user;
}
async function send(action: 'connect' | 'check' | 'disconnect', user: Owned | undefined, form: Record<string, string> = {}) {
  const event = await webEvent(app.connection, `/settings/notifications?/${action}`, { method: 'POST', token: user && (await tokenFor(app.connection, { id: user.userId })), form });
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await outcomeOf(() => (actions[action] as Run)(event as never)), logs };
}
const shownTo = async (user: Owned) => ((await outcomeOf(async () => (load as Run)((await webEvent(app.connection, '/settings/notifications', { token: await tokenFor(app.connection, { id: user.userId }) })) as never))) as { data: { telegram: unknown } }).data.telegram;
interface Link {
  bot: string;
  code: string;
  address: string;
}
const connect = async (user: Owned) => ((await send('connect', user)).outcome as { data: { link: Link } }).data.link;
const refused = (status: number, message: string) => ({ failure: { status, data: { errors: { form: message }, values: {} } } });
const OVER = `That link does not work any more. Each one works once, for ${LINK_MINUTES} minutes. Connect Telegram again.`;

describe('Telegram on the notifications page', () => {
  it('connects the chat of a user who presses Start, and disconnects it', async () => {
    const user = await owner();
    expect(await shownTo(user)).toEqual({ ready: true, own: true, unreadable: false, chat: null });
    const { outcome } = await send('connect', user);
    const { link } = (outcome as { data: { link: Link } }).data;
    expect(outcome).toEqual({ data: { link: { bot: 'finds_test_bot', code: link.code, address: `https://t.me/finds_test_bot?start=${link.code}` }, waiting: false } });
    expect((await send('check', user, { bot: link.bot, code: link.code })).outcome).toEqual({ data: { link, waiting: true } });
    telegram.press(link.code, 99);
    const { outcome: checked, logs } = await send('check', user, { bot: link.bot, code: link.code });
    expect(checked).toEqual({ data: { connected: true } });
    expect(logs.raw()).not.toContain(link.code);
    expect(await shownTo(user)).toMatchObject({ chat: { createdAt: expect.any(Date), failedAt: null, endedAt: null } });
    expect((await send('disconnect', user)).outcome).toEqual({ data: { disconnected: true } });
    expect(await shownTo(user)).toMatchObject({ chat: null });
    expect((await send('disconnect', user)).outcome).toEqual(refused(404, 'Telegram is not connected any more.'));
  });

  it('ends a link that was not used yet with the chat, so pressing Start on it later connects nothing', async () => {
    const user = await owner();
    const first = await connect(user);
    telegram.press(first.code, 98);
    await send('check', user, { bot: first.bot, code: first.code });
    const unused = await connect(user);
    expect((await send('disconnect', user)).outcome).toEqual({ data: { disconnected: true } });
    telegram.press(unused.code, 98);
    expect((await send('check', user, { bot: unused.bot, code: unused.code })).outcome).toEqual(refused(410, OVER));
    expect(await shownTo(user)).toMatchObject({ chat: null });
  });

  it('says that a link is over once it expired, also when an earlier chat ended', async () => {
    for (const ended of [false, true]) {
      const user = await owner();
      if (ended) await app.connection.db.insert(telegramChats).values({ userId: user.userId, chatId: 1, endedAt: new Date() });
      const { bot, code } = await connect(user);
      await app.connection.db.update(telegramLinks).set({ expiresAt: new Date() }).where(eq(telegramLinks.userId, user.userId));
      telegram.press(code, 5);
      expect((await send('check', user, { bot, code })).outcome).toEqual(refused(410, OVER));
    }
  });

  it('refuses a form that holds no link, and does not repeat its code', async () => {
    const user = await owner();
    const { outcome } = await send('check', user, { bot: 'https://evil.example', code: 'mine' });
    const message = 'That link could not be read. Connect Telegram again.';
    expect(outcome).toEqual({ failure: { status: 400, data: { errors: { bot: message, code: message }, values: { bot: 'https://evil.example' } } } });
  });

  it('says what to do about the user’s own bot', async () => {
    const answers: [Answer, { failure: { status: number; data: object } }][] = [
      [{ status: 401, body: { ok: false, description: 'Unauthorized' } }, refused(422, 'Telegram does not know this bot token. Copy it again from @BotFather and save it under Provider keys.')],
      [{ status: 404, body: { ok: false, description: 'Not Found' } }, refused(422, 'Telegram does not know this bot token. Copy it again from @BotFather and save it under Provider keys.')],
      [{ status: 409, body: { ok: false, description: 'Conflict: can’t use getUpdates method while webhook is active' } }, refused(409, 'Another program reads this bot’s messages. Stop it, or make a new bot for ClientSearch and save its token under Provider keys.')],
      [{ status: 500, body: 'broken' }, refused(502, 'Telegram did not answer as it should. Try again in a few minutes.')]
    ];
    const user = await owner();
    const { bot, code, address } = await connect(user);
    for (const [answer, expected] of answers) {
      service.answer(botPath('getUpdates'), answer);
      const { outcome, logs } = await send('check', user, { bot, code });
      // The link still works, so the page goes on showing it.
      expect(outcome).toEqual({ failure: { ...expected.failure, data: { ...expected.failure.data, link: { bot, code, address }, waiting: false } } });
      expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Telegram not connected: its bot could not be used', status: answer.status, workspaceId: user.workspaceId });
    }
    expect((await send('connect', await owner('not-a-token'))).outcome).toEqual(answers[0]![1]);
  });

  it('asks for a bot when none is saved or its token can no longer be read', async () => {
    const [none, unreadable] = [await owner(null), await owner(TEST_BOT_TOKEN, Buffer.alloc(32, 9))];
    expect([await shownTo(none), await shownTo(unreadable)]).toEqual([{ ready: false, own: true, unreadable: false, chat: null }, { ready: false, own: true, unreadable: true, chat: null }]);
    for (const user of [none, unreadable]) expect((await send('connect', user)).outcome).toEqual(refused(409, 'Save your bot’s token under Provider keys first.'));
  });

  it('counts each user’s tries', async () => {
    const [user, other] = [await owner(null), await owner(null)];
    for (let tries = 0; tries < LIMITS.telegram.max; tries += 1) await send('connect', user);
    expect((await send('check', user)).outcome).toMatchObject({ failure: { status: 429 } });
    expect((await send('connect', other)).outcome).toMatchObject({ failure: { status: 409 } });
  });

  it('is only for a signed-in owner of a workspace, and leaves other users’ chats alone', async () => {
    const [user, member] = [await owner(), await owner()];
    await app.connection.db.insert(telegramChats).values({ userId: user.userId, chatId: 3 });
    expect((await send('disconnect', member)).outcome).toEqual(refused(404, 'Telegram is not connected any more.'));
    expect(await shownTo(user)).toMatchObject({ chat: { endedAt: null } });
    await app.connection.db.update(memberships).set({ workspaceId: user.workspaceId, role: 'member' }).where(eq(memberships.userId, member.userId));
    for (const action of ['connect', 'check'] as const) expect((await send(action, member)).outcome).toMatchObject({ error: { status: 403 } });
    for (const action of ['connect', 'check', 'disconnect'] as const) await expect(send(action, undefined)).rejects.toThrow('A guarded route ran without a session');
  });
});
