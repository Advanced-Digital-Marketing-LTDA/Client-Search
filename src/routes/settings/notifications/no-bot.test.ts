import { afterAll, beforeAll, expect, it } from 'vitest';
import { newOwner } from '#lib/server/testing/alerts.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ TELEGRAM_BOT_TOKEN: undefined });
});
afterAll(() => app.close());

it('says that Telegram is off on a hosted service with no bot, which its users cannot give it', async () => {
  const { userId } = await newOwner(app.connection.db);
  const token = await tokenFor(app.connection, { id: userId });
  const event = async (path: string, method = 'GET') => (await webEvent(app.connection, path, { method, token })) as never;
  expect(await outcomeOf(async () => load(await event('/settings/notifications')))).toMatchObject({ data: { telegram: { ready: false, own: false, unreadable: false, chat: null } } });
  expect(await outcomeOf(async () => actions.connect!(await event('/settings/notifications?/connect', 'POST')))).toEqual({ failure: { status: 409, data: { errors: { form: 'Telegram alerts are off on this server.' }, values: {} } } });
});
