import { createECDH } from 'node:crypto';
import type { CDPSession, Page, Worker } from '@playwright/test';
import type { PushSubscription } from '../src/lib/server/alerts/devices.js';
import { newPushBrowser } from '../src/lib/server/testing/push-browser.js';
import { startSearchStandIn } from '../src/lib/server/testing/search-stand-in.js';
import { TEST_BOT_TOKEN } from '../src/lib/server/testing/telegram.js';
import { email, signInByLink } from './accounts.js';
import { endChat, endDevices, giveFinds, moveDevices, sendAlerts } from './finds.js';
import { expect, test } from './fixtures.js';

/** Stands in for the push service of the browser under test, which has none, by signing it up at an address there. Like a browser, it takes a new key only once an earlier sign-up is over. */
async function signsUpAt(page: Page, subscription: PushSubscription) {
  await page.addInitScript(given => {
    const signedUp = 'signed-up';
    const bytes = (key: string) => Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), each => each.charCodeAt(0)).buffer;
    const own = (key: string) => ({ endpoint: given.endpoint, options: { userVisibleOnly: true, applicationServerKey: bytes(key) }, toJSON: () => given, unsubscribe: async () => (localStorage.removeItem(signedUp), true) }) as unknown as globalThis.PushSubscription;
    PushManager.prototype.getSubscription = async () => {
      const key = localStorage.getItem(signedUp);
      return key ? own(key) : null;
    };
    PushManager.prototype.subscribe = async options => {
      if (!options?.userVisibleOnly) throw new DOMException('Notifications must be shown', 'NotAllowedError');
      if (localStorage.getItem(signedUp)) throw new DOMException('Signed up already', 'InvalidStateError');
      const key = options.applicationServerKey as string;
      if (bytes(key).byteLength !== 65) throw new DOMException('Not a public key', 'InvalidAccessError');
      localStorage.setItem(signedUp, key);
      return own(key);
    };
  }, subscription);
}

/** The registration of the app's service worker, as the browser's debugger names it. */
const registrationOf = (browser: CDPSession) =>
  new Promise<string>(resolve => {
    browser.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId));
    void browser.send('ServiceWorker.enable');
  });

/** Starts to wait for the browser to show a notification. Asking for those that show any earlier makes it drop the one it is about to show. */
async function nextNotification(browser: CDPSession): Promise<() => Promise<void>> {
  const displayed = new Promise<void>(resolve => browser.on('BackgroundService.backgroundServiceEventReceived', ({ backgroundServiceEvent }) => backgroundServiceEvent.eventName === 'Notification displayed' && resolve()));
  await browser.send('BackgroundService.setRecording', { service: 'notifications', shouldRecord: true });
  await browser.send('BackgroundService.startObserving', { service: 'notifications' });
  return () => displayed;
}

const shown = (page: Page) =>
  page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(({ title, body, tag, data }) => ({ title, body, tag, path: data as string })));

/** Presses the one notification that shows and returns the pages the app opened. The browser under test opens none itself without a real press. */
const pressed = (worker: Worker) =>
  worker.evaluate(async () => {
    // The types of these tests know pages, not service workers.
    const scope = self as unknown as { clients: { openWindow: (path: string) => Promise<null> }; registration: ServiceWorkerRegistration; NotificationEvent: new (type: string, options: { notification: Notification }) => Event; dispatchEvent: (event: Event) => boolean };
    const opened: string[] = [];
    scope.clients.openWindow = async path => (opened.push(path), null);
    const [notification] = await scope.registration.getNotifications();
    scope.dispatchEvent(new scope.NotificationEvent('notificationclick', { notification: notification! }));
    return opened;
  });

test('turn on notifications, get one of a new find that leads to it, then turn them off and on again', async ({ page, context }) => {
  const user = email('notifications');
  const { origin } = new URL(process.env.APP_URL!);
  const pushed = newPushBrowser('https://fcm.googleapis.com');
  await context.grantPermissions(['notifications'], { origin });
  await signsUpAt(page, pushed.subscription);
  await signInByLink(page, user, 'new account');
  await page.goto('/app');
  await page.getByRole('link', { name: 'Notifications' }).click();
  const here = page.getByRole('region', { name: 'This device' });
  const devices = page.getByRole('region', { name: 'Devices with notifications on' });
  await expect(here).toContainText('Off.');
  await expect(devices).toContainText('None yet.');
  await here.getByRole('button', { name: 'Turn on notifications on this device' }).click();
  await expect(here.getByRole('status')).toHaveText('On.');
  await expect(devices).toContainText(/Chrome on \w+ this device, since/);
  await page.reload();
  await expect(here.getByRole('status')).toHaveText('On.');

  // The browser's push service, at an address on this machine: the worker's side sends to it, and it passes that on to the browser.
  const service = await startSearchStandIn();
  try {
    service.respond(pushed.path, () => ({ status: 201 }));
    await moveDevices(user, `${service.origin}${pushed.path}`);
    await giveFinds(user, ['Need a pool in Austin'], { notified: true });
    await sendAlerts(user);
    await expect.poll(service.received).toHaveLength(1);
  } finally {
    await service.close();
  }
  const message = pushed.read(service.received()[0]!);
  const browser = await context.newCDPSession(page);
  const displayed = await nextNotification(browser);
  await browser.send('ServiceWorker.deliverPushMessage', { origin, registrationId: await registrationOf(browser), data: JSON.stringify(message) });
  await displayed();
  expect(await shown(page)).toEqual([{ title: 'Need a pool in Austin', body: 'Score 90 · example.com · Pools', tag: message.tag, path: message.path }]);
  expect(await pressed(context.serviceWorkers()[0]!)).toEqual([message.path]);
  await expect.poll(() => shown(page)).toEqual([]);
  await page.goto(message.path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Need a pool in Austin');

  await page.goto('/settings/notifications');
  const turnOff = async () => {
    await devices.getByRole('button', { name: /^Turn off on Chrome on \w+, this device, since/ }).click();
    await expect(page.getByText('Turned off.')).toBeVisible();
    await expect(here).toContainText('Off.');
    await expect(devices).toContainText('None yet.');
  };
  await turnOff();
  // The browser answers just as it did before, each time on the same page.
  for (const time of ['second', 'third']) {
    await here.getByRole('button', { name: 'Turn on notifications on this device' }).click();
    await expect(here.getByRole('status'), `turned on a ${time} time`).toHaveText('On.');
    await turnOff();
  }
});

test('a device that stopped taking notifications says so and can be turned on again', async ({ page, context }) => {
  const user = email('notifications-stopped');
  await context.grantPermissions(['notifications'], { origin: new URL(process.env.APP_URL!).origin });
  await signsUpAt(page, newPushBrowser('https://fcm.googleapis.com').subscription);
  await signInByLink(page, user, 'new account');
  await page.goto('/settings/notifications');
  const here = page.getByRole('region', { name: 'This device' });
  const turnOn = async () => {
    // The page says it is on once the server has saved it, not before.
    let answer = () => {};
    const waiting = new Promise<void>(resolve => (answer = resolve));
    await page.route('**/settings/notifications?/on', async route => {
      await waiting;
      await route.continue();
    });
    const sent = page.waitForRequest('**/settings/notifications?/on');
    await here.getByRole('button', { name: 'Turn on notifications on this device' }).click();
    await sent;
    await expect(here.getByRole('button', { name: 'Turning on…' })).toBeDisabled();
    await expect(here.getByRole('status')).toHaveCount(0);
    answer();
    await expect(here.getByRole('status')).toHaveText('On.');
    await page.unroute('**/settings/notifications?/on');
  };
  await turnOn();
  const stops: (() => Promise<unknown>)[] = [
    // The push service said it is gone, the browser dropped it, and it was made with another key of the app.
    () => endDevices(user),
    () => page.evaluate(() => localStorage.removeItem('signed-up')),
    () => page.evaluate(key => localStorage.setItem('signed-up', key), createECDH('prime256v1').generateKeys('base64url'))
  ];
  for (const stop of stops) {
    await stop();
    await page.reload();
    await expect(here).toContainText('This browser stopped taking notifications. Turn them on again to get them.');
    await turnOn();
    await expect(page.getByRole('button', { name: /^Turn off on/ })).toHaveCount(1);
  }
});

test('a browser whose user refuses notifications says so and stays off', async ({ page }) => {
  await page.addInitScript(() => (Notification.requestPermission = async () => 'default'));
  await signInByLink(page, email('notifications-refused'), 'new account');
  await page.goto('/settings/notifications');
  await page.getByRole('button', { name: 'Turn on notifications on this device' }).click();
  await expect(page.getByRole('alert')).toHaveText('Notifications were not allowed. Try again and choose Allow.');
  await expect(page.getByRole('region', { name: 'Devices with notifications on' })).toContainText('None yet.');
});

test('connect Telegram with a bot of one’s own, again after its chat ended, then disconnect it', async ({ page, request }) => {
  const user = email('telegram');
  await signInByLink(page, user, 'new account');
  await page.goto('/settings/notifications');
  const telegram = page.getByRole('region', { name: 'Telegram' });
  await telegram.getByRole('link', { name: 'Provider keys' }).click();
  await page.getByLabel('Bot token').fill(TEST_BOT_TOKEN);
  await page.getByRole('button', { name: 'Save Telegram key' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved the Telegram key.');
  await page.goto('/settings/notifications');
  const done = telegram.getByRole('button', { name: 'I pressed Start in Telegram' });
  const connect = telegram.getByRole('button', { name: 'Connect Telegram', exact: true });
  /** Asks for a link and presses Start in Telegram. */
  const start = async () => {
    await connect.click();
    const link = new URL((await telegram.getByRole('link', { name: 'Open @finds_test_bot in Telegram' }).getAttribute('href'))!);
    expect(`${link.origin}${link.pathname}`).toBe('https://t.me/finds_test_bot');
    await request.post(`http://127.0.0.1:${process.env.E2E_OUTSIDE_PORT}/telegram/start`, { data: link.searchParams.get('start')!, headers: { 'content-type': 'text/plain' } });
  };
  await connect.click();
  await done.click();
  await expect(telegram.getByRole('status')).toHaveText('Your chat has not reached us yet. Open Telegram, press Start and try again.');
  await page.reload();
  await start();
  await done.click();
  await expect(telegram.getByRole('status')).toHaveText('Connected. New finds come to your chat with the bot.');
  await expect(connect).toHaveCount(0);

  await endChat(user);
  await page.goto('/settings/notifications');
  await expect(telegram).toContainText('Your chat stopped taking messages on');
  await start();
  await done.click();
  await expect(telegram.getByRole('status')).toHaveText('Connected. New finds come to your chat with the bot.');
  await expect(telegram).not.toContainText('stopped taking messages');

  await telegram.getByRole('button', { name: 'Disconnect Telegram' }).click();
  await expect(telegram.getByRole('status')).toHaveText('Disconnected.');
  await expect(connect).toBeVisible();
});
