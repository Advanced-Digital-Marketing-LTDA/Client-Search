import { email, signInByLink } from './accounts.js';
import { overdraw, useExa } from './finds.js';
import { expect, test } from './fixtures.js';

// Only the hosted service sells anything, so this runs against a second app, in that mode.
const hosted = process.env.HOSTED_APP_URL;
if (!hosted) throw new Error('Set HOSTED_APP_URL to an app running with DEPLOYMENT_MODE=hosted, for example http://localhost:4333');
test.use({ baseURL: hosted });

test('buy a credit pack, the monthly plan and then the lifetime plan at Stripe, and come back to each', async ({ page }) => {
  await signInByLink(page, email('buyer'), 'new account');
  await page.getByRole('link', { name: 'Plan and credits' }).click();
  await expect(page).toHaveURL(/\/settings\/billing$/);
  await expect(page.getByText('0 credits left')).toBeVisible();

  await page.getByRole('button', { name: 'Buy 1,500 credits for $9.99' }).click();
  await page.waitForURL(url => url.pathname.startsWith('/stripe/pay/'));
  await page.goBack();
  await expect(page.getByText('0 credits left')).toBeVisible();
  await page.getByRole('button', { name: 'Buy 1,500 credits for $9.99' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Paid. What you bought is here.');
  await expect(page.getByText('1,500 credits left')).toBeVisible();

  await page.getByRole('button', { name: 'Get the monthly plan for $13.99 a month' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByText('3,500 credits left')).toBeVisible();
  await expect(page.getByText(/^2,000 of them came with your plan and run out on /)).toBeVisible();
  await expect(page.getByText(/ has the monthly plan: 2,000 credits each month for \$13\.99\. It renews on /)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Get the monthly plan/ })).toHaveCount(0);
  // Coming back to the page a payment ended on adds nothing more.
  await page.reload();
  await expect(page.getByText('3,500 credits left')).toBeVisible();

  await page.getByRole('button', { name: 'Get the lifetime plan for $72.99' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByText(/ has the lifetime plan\. Its searches run on your own provider keys/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Get|Buy) / })).toHaveCount(0);
  await page.getByRole('link', { name: 'See your provider keys' }).click();
  await expect(page.getByText('Your lifetime plan runs searches and AI on the keys you save here.')).toBeVisible();
});

test('read the pricing before signing up, then see the usage of a new workspace', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'See the pricing' }).click();
  await expect(page.getByText('$13.99 a month', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Exa 3 credits a search', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'xAI 1 credit for each X post read' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Create your account' }).click();
  await expect(page).toHaveURL(/\/signup$/);
  const user = email('usage');
  await signInByLink(page, user, 'new account');
  await page.getByRole('link', { name: 'Usage' }).click();
  await expect(page.getByText('You have no running searches on paid engines.')).toBeVisible();
  await useExa(user, 10);
  await page.reload();
  const now = new Date();
  const month = now.toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  await expect(page.getByText(`Credits your running searches are estimated to take in ${month}: ${days * 3}. Taken by searches so far: 30.`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Engine searches your running searches are estimated to take in ${month}: ${days}. Taken by searches so far: 10.`, { exact: true })).toBeVisible();
  await expect(page.getByText('69 credits left.')).toBeVisible();
  await expect(page.getByRole('row', { name: `Exa 10 ${days} 30` })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Reply ideas 1' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('credits used beyond what a workspace had come off the next ones it gets', async ({ page }) => {
  const user = email('overdrawn');
  await signInByLink(page, user, 'new account');
  await overdraw(user, 12);
  await page.goto('/settings/billing');
  await expect(page.getByText(/^0 credits left$/)).toBeVisible();
  await expect(page.getByText('You have used 12 more than you had. They come off the next credits you get.')).toBeVisible();
  await page.getByRole('button', { name: 'Buy 1,500 credits for $9.99' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByText('1,488 credits left')).toBeVisible();
});
