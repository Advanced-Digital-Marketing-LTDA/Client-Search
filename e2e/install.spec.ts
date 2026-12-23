import { expect, test } from './fixtures.js';
import { hosted } from './hosted.js';

test('a visitor learns how to get the app, which the browser can install, and is asked to sign in before turning notifications on', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Get the app for your phone' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Get the app' })).toBeVisible();
  const browser = await page.context().newCDPSession(page);
  // What Chrome itself finds missing before it offers to install a web app.
  await expect.poll(async () => (await browser.send('Page.getInstallabilityErrors')).installabilityErrors.filter(({ errorId }) => errorId !== 'in-incognito')).toEqual([]);
  await page.getByRole('link', { name: 'Notifications' }).click();
  await expect(page).toHaveURL(/\/signin\?/);
});

test('the hosted service offers its Android app for download', async ({ page }) => {
  await page.goto(new URL('/install', hosted).href);
  await page.route('https://downloads.example/**', route => route.fulfill({ body: 'app', headers: { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment' } }));
  const asked = page.waitForRequest('https://downloads.example/**');
  await page.getByRole('link', { name: 'Download for Android' }).click();
  expect((await asked).url()).toBe('https://downloads.example/clientsearch.apk');
});
