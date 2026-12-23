import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clients, memberships, searches } from '#lib/server/db/schema.js';
import { newOwner, TEST_PUSH } from '#lib/server/testing/alerts.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { newPushBrowser } from '#lib/server/testing/push-browser.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { botPath, TEST_BOT_TOKEN } from '#lib/server/testing/telegram.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
let telegram: SearchStandIn;
beforeAll(async () => {
  telegram = await startSearchStandIn();
  app = await startWebApp({ TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN }, { telegram: telegram.origin });
});
afterAll(async () => {
  await app.close();
  await telegram.close();
});

type Run = (event: never) => unknown;
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const FCM = 'https://fcm.googleapis.com';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
/** A browser its user is signed in on. */
const signIn = async (user?: { userId: string }) => {
  const { userId } = user ?? (await newOwner(app.connection.db));
  return { userId, token: await tokenFor(app.connection, { id: userId }) };
};
type Browser = Awaited<ReturnType<typeof signIn>>;

const page = async (browser?: Browser) => outcomeOf(async () => (load as Run)((await webEvent(app.connection, '/settings/notifications', { token: browser?.token })) as never));
const devicesOn = async (browser: Browser) => ((await page(browser)) as { data: { devices: { id: string; name: string; endpoint: string | null; here: boolean }[] } }).data.devices;
/** Sends a form from a browser, and returns its outcome and the lines it logged. */
async function send(action: 'on' | 'off' | 'connect', browser: Browser | undefined, form: Record<string, string> = {}) {
  const event = await webEvent(app.connection, `/settings/notifications?/${action}`, { method: 'POST', token: browser?.token, form });
  event.request.headers.set('user-agent', FIREFOX);
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await outcomeOf(() => (actions[action] as Run)(event as never)), logs };
}
const turnOn = (browser: Browser | undefined, { subscription } = newPushBrowser(FCM)) => send('on', browser, { subscription: JSON.stringify(subscription) });

describe('the notifications page', () => {
  it('turns notifications on for the browser that asks and off for any device of its user', async () => {
    const phone = await signIn();
    const laptop = await signIn(phone);
    expect(await page(phone)).toEqual({ data: { publicKey: TEST_PUSH.publicKey, devices: [], telegram: { ready: true, own: false, unreadable: false, chat: null }, searches: 0, notifying: [], clients: [] } });
    const pushed = newPushBrowser(FCM);
    expect((await turnOn(phone, pushed)).outcome).toEqual({ data: { turnedOn: true } });
    const [device] = await devicesOn(phone);
    expect(device).toMatchObject({ name: 'Firefox on Linux', endpoint: pushed.subscription.endpoint, here: true });
    expect(await devicesOn(laptop)).toEqual([{ ...device, endpoint: null, here: false }]);
    expect((await send('off', laptop, { device: device!.id })).outcome).toEqual({ data: { turnedOff: true } });
    expect(await devicesOn(phone)).toEqual([]);
  });

  it('names the searches and clients of the workspace that notify its owner, and which of them are paused', async () => {
    const owner = await newOwner(app.connection.db);
    const search = { workspaceId: owner.workspaceId, phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', notifySince: new Date() } as const;
    await app.connection.db.insert(searches).values([{ ...search, name: 'Pools' }, { ...search, name: 'Ponds', pausedAt: new Date() }, { ...search, name: 'Spas', notifySince: null }].map((each, at) => ({ ...each, createdAt: new Date(at), phrases: [...each.phrases], exclusions: [], routes: [] })));
    const client = { workspaceId: owner.workspaceId, tasksPerDay: 1, hour: 9, timeZone: 'UTC', email: true, nextAt: new Date('2460-01-01T00:00:00.000Z') };
    await app.connection.db.insert(clients).values([{ ...client, name: 'Acme', notify: true }, { ...client, name: 'Best', notify: false }]);
    expect(await page(await signIn(owner))).toMatchObject({ data: { searches: 3, notifying: [{ name: 'Pools', paused: false }, { name: 'Ponds', paused: true }], clients: ['Acme'] } });
  });

  it('refuses what is not a subscription, or one on a service it does not know, and logs neither address', async () => {
    const browser = await signIn();
    const unread = { failure: { status: 400, data: { errors: { form: 'Your browser’s answer could not be read. Reload the page and try again.' }, values: {} } } };
    const cases: [Record<string, string>, unknown][] = [
      [{}, [': invalid_type']],
      [{ subscription: `{"endpoint":"${FCM}/wp/cut` }, 'not JSON'],
      [{ subscription: JSON.stringify({ endpoint: `${FCM}/wp/cut`, keys: { auth: 'cut' } }) }, ['keys.p256dh: invalid_type', 'keys.auth: custom']]
    ];
    for (const [form, reason] of cases) {
      const { outcome, logs } = await send('on', browser, form);
      expect(outcome).toEqual(unread);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Notifications not changed for a device', userId: browser.userId, reason }));
      expect(logs.raw()).not.toContain('cut');
    }
    const elsewhere = newPushBrowser('https://10.0.0.1');
    const { outcome, logs } = await turnOn(browser, elsewhere);
    expect(outcome).toEqual({ failure: { status: 422, data: { errors: { form: 'ClientSearch cannot reach this browser’s notification service. Turn them on in Chrome, Edge, Firefox or Safari.' }, values: {} } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Notifications not changed for a device', service: '10.0.0.1' }));
    expect(logs.raw()).not.toContain(elsewhere.path);
    expect(await devicesOn(browser)).toEqual([]);
  });

  it('fails loudly, rather than blame the browser, when what it sent does not arrive', async () => {
    const event = await webEvent(app.connection, '/settings/notifications?/on', { method: 'POST', token: (await signIn()).token, body: 'cut off' });
    await expect((actions.on as Run)(event as never)).rejects.toThrow();
  });

  it('answers 404 to a device that is another user’s or unknown, and leaves it on', async () => {
    const [owner, stranger] = [await signIn(), await signIn()];
    await turnOn(owner);
    const [device] = await devicesOn(owner);
    for (const id of [device!.id, randomUUID()]) expect((await send('off', stranger, { device: id })).outcome).toEqual({ failure: { status: 404, data: { errors: { form: 'That device is not in the list any more.' }, values: {} } } });
    expect((await send('off', stranger, { device: 'x' })).outcome).toMatchObject({ failure: { status: 400, data: { errors: { device: 'Pick a device from the list.' } } } });
    expect(await devicesOn(owner)).toEqual([device]);
  });

  it('tells a user of the hosted service, whose bot is the app’s, only to try again when Telegram refuses it', async () => {
    const browser = await signIn();
    for (const status of [401, 409]) {
      telegram.answer(botPath('getMe'), { status, body: { ok: false, description: 'No' } });
      expect((await send('connect', browser)).outcome).toEqual({ failure: { status: 502, data: { errors: { form: 'Telegram did not answer as it should. Try again in a few minutes.' }, values: {} } } });
    }
  });

  it('is only for a signed-in owner of a workspace', async () => {
    const [owner, member] = [await newOwner(app.connection.db), await signIn()];
    await app.connection.db.update(memberships).set({ workspaceId: owner.workspaceId, role: 'member' }).where(eq(memberships.userId, member.userId));
    expect(await page(member)).toMatchObject({ error: { status: 403 } });
    expect((await turnOn(member)).outcome).toMatchObject({ error: { status: 403 } });
    await expect(page()).rejects.toThrow(SIGNED_OUT);
    await expect(turnOn(undefined)).rejects.toThrow(SIGNED_OUT);
    await expect(send('off', undefined, { device: randomUUID() })).rejects.toThrow(SIGNED_OUT);
  });
});
