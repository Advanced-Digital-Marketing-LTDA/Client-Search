import { email, signInByLink } from './accounts.js';
import { overdraw } from './finds.js';
import { expect, test } from './fixtures.js';

// Only the hosted service sells anything, so this runs against a second app, in that mode.
const hosted = process.env.HOSTED_APP_URL;
if (!hosted) throw new Error('Set HOSTED_APP_URL to an app running with DEPLOYMENT_MODE=hosted, for example http://localhost:4333');
test.use({ baseURL: hosted });

test('buy a credit pack, the monthly plan and then the lifetime plan at Stripe, turn automatic top-up on and off, and come back to each', async ({ page, browserProblems }) => {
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

  await page.getByLabel('Pack to buy').selectOption('5,000 credits for $31.99');
  await page.getByLabel('When fewer credits are left than').fill('6000');
  await page.getByRole('button', { name: 'Turn on automatic top-up' }).click();
  await expect(page.getByText('Type 5,000 or less, the credits in the pack.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Automatic top-up was not saved. Change the field with a message.');
  await expect(page.getByLabel('Pack to buy')).toHaveValue('credits_5000');
  await page.getByLabel('When fewer credits are left than').fill('300');
  // The connection drops while the form is on its way.
  await page.route('**/settings/billing?/topUp', route => route.abort());
  await page.getByRole('button', { name: 'Turn on automatic top-up' }).click();
  await expect(page.getByRole('alert').first()).toHaveText(/^Something went wrong\. Nothing you typed was lost, so try again\./);
  await expect(page.getByLabel('When fewer credits are left than')).toHaveValue('300');
  await page.unroute('**/settings/billing?/topUp');
  // The form that was refused and the one whose connection dropped, and nothing else.
  await expect.poll(() => [...browserProblems].sort()).toEqual([
    expect.stringMatching(/^console error: Client error .* TypeError: Failed to fetch/),
    expect.stringMatching(/^console error: Failed to load resource: net::ERR_FAILED at .*\?\/topUp$/),
    expect.stringMatching(/^console error: Failed to load resource: .* status of 400 .*\?\/topUp$/),
    expect.stringMatching(/^request failed: POST .*\?\/topUp net::ERR_FAILED$/),
    expect.stringMatching(/^response 400: POST .*\?\/topUp$/)
  ]);
  browserProblems.length = 0;
  await page.getByRole('button', { name: 'Turn on automatic top-up' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Your card is saved.');
  await expect(page.getByText('On. When you have fewer than 300 credits, we charge your card $31.99 for 5,000 more, at most 3 times a month.')).toBeVisible();
  const topUp = page.getByRole('region', { name: 'Automatic top-up' });
  await topUp.getByLabel('Packs a month, at most').fill('2');
  await topUp.getByRole('button', { name: 'Save automatic top-up' }).click();
  await expect(topUp.getByRole('status')).toHaveText('Saved.');
  await expect(topUp.getByText('at most 2 times a month')).toBeVisible();
  await page.route('**/settings/billing?/topUp', route => route.abort());
  await topUp.getByRole('button', { name: 'Save automatic top-up' }).click();
  await expect(topUp.getByRole('alert')).toHaveText(/^Something went wrong\./);
  await expect(topUp.getByRole('status')).toHaveCount(0);
  await topUp.getByRole('button', { name: 'Turn off automatic top-up' }).click();
  await expect(topUp.getByRole('status')).toHaveText('Saved.');
  await expect(topUp.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => browserProblems.length).toBe(3);
  browserProblems.length = 0;
  await expect(page.getByRole('button', { name: 'Turn on automatic top-up' })).toBeVisible();
  await expect(page.getByText('3,500 credits left')).toBeVisible();

  await page.getByRole('button', { name: 'Get the lifetime plan for $72.99' }).click();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByText(/ has the lifetime plan\. Its searches run on your own provider keys/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Get|Buy) / })).toHaveCount(0);
  await page.getByRole('link', { name: 'See your provider keys' }).click();
  await expect(page.getByText('Your lifetime plan runs searches and AI on the keys you save here.')).toBeVisible();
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
