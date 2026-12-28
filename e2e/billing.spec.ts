import { email, signInByLink } from './accounts.js';
import { overdraw, useExa } from './finds.js';
import { expect, test } from './fixtures.js';
import { hosted } from './hosted.js';
import { saveKey } from './keys.js';

// Only the hosted service sells anything, so this runs against a second app, in that mode.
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
  await page.getByRole('link', { name: 'Add your provider keys' }).click();
  await expect(page.getByText('Your lifetime plan runs searches and AI on the keys you save here.')).toBeVisible();
});

test('read the pricing before signing up, then see the usage of a new workspace', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'See the pricing' }).click();
  await expect(page.getByText('$13.99 a month', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Exa 14 credits a search, and each platform is a search of its own', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'DataForSEO 12 credits a search, 4 on the open web, and each site is a search of its own', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Apify 3 credits a search on Indeed, 11 credits a search on Reddit, 16 credits a search on Instagram', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'xAI 5 credits for each X post read' })).toBeVisible();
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
  await expect(page.getByText(`Credits your running searches are estimated to take in ${month}: ${days * 14}. Taken by searches so far: 140.`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Engine searches your running searches are estimated to take in ${month}: ${days}. Taken by searches so far: 10.`, { exact: true })).toBeVisible();
  await expect(page.getByText('59 credits left.')).toBeVisible();
  await expect(page.getByRole('row', { name: `Exa 10 ${days} 140` })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Reply ideas 1' })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Deleted searches and posts to answer 1 14' })).toBeVisible();
  await page.getByRole('row', { name: `Pools 9 ${days} 126` }).getByRole('link', { name: 'Pools' }).click();
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await page.goBack();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('see the credits each engine takes, and what a search takes each run, a day or week and a month', async ({ page }) => {
  await signInByLink(page, email('multiples'), 'new account');
  await page.goto('/app/searches/new');
  const estimate = page.getByRole('region', { name: 'Estimate', exact: true });
  const figure = (label: string) => estimate.locator('div', { has: page.getByText(label, { exact: true }) }).getByRole('definition');
  const engine = (name: string) => page.getByRole('checkbox', { name });
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder\nneed a pool builder');
  for (const platform of ['X', 'LinkedIn posts', 'Public Facebook groups', 'Instagram', 'Threads', 'Upwork', 'Indeed', 'Job and gig boards', 'Forums and Q&A sites']) await page.getByRole('checkbox', { name: platform, exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Open web', exact: true }).check();
  await expect(page.getByRole('group', { name: 'Search engines' })).toHaveAccessibleDescription('At 5×, one search takes 5 credits.');
  await expect(engine('Perplexity: ')).toHaveAccessibleName(/ 1× credits\. 4 searches a run, 4 credits$/);
  await expect(engine('DataForSEO: ')).toHaveAccessibleName(/ 12× credits, 4× on the open web\. 4 searches a run, 32 credits$/);
  await expect(engine('xAI: ')).toHaveAccessibleName(/ 5× credits for each X post read\. 0 searches a run$/);
  // Its credits on each site, then what this search takes on it: two phrases, on Reddit alone.
  await expect(engine('Apify: ')).toHaveAccessibleName(/ 3× credits on Indeed, 11× credits on Reddit, 16× credits on Instagram\. 2 searches a run, 22 credits$/);
  await engine('DataForSEO: ').check();
  await expect(figure('Credits each run')).toHaveText('36');
  await expect(figure('Credits a day')).toHaveText('36');
  await expect(figure('Credits a month')).toHaveText('1,080');
  await page.getByLabel('Search again').selectOption('Every 12 hours');
  await expect(figure('Credits each run')).toHaveText('36');
  await expect(figure('Credits a day')).toHaveText('72');
  await expect(figure('Credits a month')).toHaveText('2,160');
  await page.getByLabel('Search again').selectOption('Every week');
  await expect(figure('Credits a week')).toHaveText('36');
  await expect(figure('Credits a month')).toHaveText('154');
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

test('a free account saves its own keys and is sold nothing', async ({ page }, testInfo) => {
  // The hosted app has one in its FREE_ACCOUNT_EMAILS for each kind of device.
  await signInByLink(page, `free-${testInfo.project.name}@e2e.clientsearch.example`, 'if asked');
  await page.goto('/settings/billing');
  await expect(page.getByText(/ has the lifetime plan\. Its searches run on your own provider keys and use no credits\./)).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Buy|Get) / })).toHaveCount(0);
  await page.getByRole('link', { name: 'Add your provider keys' }).click();
  try {
    await saveKey(page, 'Perplexity');
  } finally {
    // The account outlives one run of the suite, so the next one can save a key again.
    await page.getByRole('button', { name: 'Remove Perplexity key' }).click();
    await expect(page.getByRole('button', { name: 'Save Perplexity key' })).toBeVisible();
  }
});
