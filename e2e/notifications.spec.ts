import type { CDPSession, Page } from '@playwright/test';
import { pushMessage } from '../src/lib/server/alerts/push.js';
import type { PushSubscription } from '../src/lib/server/alerts/devices.js';
import { newPushBrowser } from '../src/lib/server/testing/push-browser.js';
import { email, signInByLink } from './accounts.js';
import { giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';

/** Stands in for the push service of the browser under test, which has none, by signing it up at an address there. */
async function signsUpAt(page: Page, subscription: PushSubscription) {
  await page.addInitScript(given => {
    const signedUp = 'signed-up';
    const own = () => ({ endpoint: given.endpoint, toJSON: () => given, unsubscribe: async () => (localStorage.removeItem(signedUp), true) }) as unknown as globalThis.PushSubscription;
    PushManager.prototype.getSubscription = async () => (localStorage.getItem(signedUp) ? own() : null);
    PushManager.prototype.subscribe = async () => (localStorage.setItem(signedUp, 'yes'), own());
  }, subscription);
}

/** The registration of the app's service worker, as the browser's debugger names it. */
const registrationOf = (browser: CDPSession) =>
  new Promise<string>(resolve => {
    browser.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId));
    void browser.send('ServiceWorker.enable');
  });

const shown = (page: Page) =>
  page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(({ title, body, tag, data }) => ({ title, body, tag, path: data as string })));

test('turn on notifications, get one of a new find that leads to it, then turn them off', async ({ page, context }) => {
  const user = email('notifications');
  const { origin } = new URL(process.env.APP_URL!);
  await context.grantPermissions(['notifications'], { origin });
  await signsUpAt(page, newPushBrowser('https://fcm.googleapis.com').subscription);
  await signInByLink(page, user, 'new account');
  await giveFinds(user, ['Need a pool in Austin']);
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

  await page.goto('/app');
  const link = page.getByRole('link', { name: 'Need a pool in Austin' });
  const path = new URL((await link.getAttribute('href'))!, origin).pathname;
  const message = pushMessage('tag-1', { id: 'search', name: 'Pools' }, [{ id: path.split('/').at(-1)!, title: 'Need a pool in Austin', summary: 'Wants a pool built.', site: 'reddit.com', score: 90 }]);
  const browser = await context.newCDPSession(page);
  await browser.send('ServiceWorker.deliverPushMessage', { origin, registrationId: await registrationOf(browser), data: JSON.stringify(message) });
  await expect.poll(() => shown(page)).toEqual([{ title: 'Need a pool in Austin', body: 'Score 90 · reddit.com · Pools', tag: 'tag-1', path }]);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Need a pool in Austin');

  await page.goto('/settings/notifications');
  await devices.getByRole('button', { name: /^Turn off on Chrome on/ }).click();
  await expect(page.getByText('Turned off.')).toBeVisible();
  await expect(here).toContainText('Off.');
  await expect(devices).toContainText('None yet.');
});

test('a browser whose user refuses notifications says so and stays off', async ({ page }) => {
  await page.addInitScript(() => (Notification.requestPermission = async () => 'default'));
  await signInByLink(page, email('notifications-refused'), 'new account');
  await page.goto('/settings/notifications');
  await page.getByRole('button', { name: 'Turn on notifications on this device' }).click();
  await expect(page.getByRole('alert')).toHaveText('Notifications were not allowed. Try again and choose Allow.');
  await expect(page.getByRole('region', { name: 'Devices with notifications on' })).toContainText('None yet.');
});
