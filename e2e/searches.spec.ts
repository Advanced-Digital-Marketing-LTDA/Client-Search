import type { Page } from '@playwright/test';
import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';
import { DECLINED_OFFER, PAIN_POINTS } from './global-setup.js';
import { saveKey } from './keys.js';

// A search with nothing filled in answers 400, and one with no key 409.
test.use({ allowedStatuses: [400, 409] });

/** A figure of the estimate card, by its label. */
const figure = (page: Page, label: string) => page.getByRole('region', { name: 'Monthly estimate' }).locator('div', { has: page.getByText(label, { exact: true }) }).getByRole('definition');

/** Says who the search is for and what it solves for them. */
async function fillAudience(page: Page) {
  await page.getByLabel('Who it is for').fill('Homeowners');
  await page.getByLabel('Pain points it solves').fill('no builder calls back');
}

// The suite's app runs as a self-hosted server, so every workspace saves its own keys.
test('mark the finds of a preview, and the saved search keeps the marks', async ({ page }) => {
  await signInByLink(page, email('searches-preview'), 'new account');
  await page.goto('/settings/keys');
  for (const provider of ['Perplexity', 'Anthropic (Claude)']) await saveKey(page, provider);
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools for homeowners in Austin, Texas');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('need a pool');
  await page.getByRole('button', { name: 'Preview this search' }).click();
  await expect(page.getByText('Found 2 posts.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Pool wanted in Austin' })).toHaveAttribute('href', 'https://www.reddit.com/r/pools/comments/0/');
  // Its scores tell what to expect only of the offer they were given for.
  await expect(figure(page, 'Finds a month, about')).toBeVisible();
  await page.getByRole('radio', { name: 'A product people buy' }).check();
  await expect(figure(page, 'Finds a month, about')).toHaveCount(0);
  await page.getByRole('radio', { name: 'A service people hire you for' }).check();
  await expect(figure(page, 'Finds a month, about')).toBeVisible();
  await page.getByLabel('What you sell and where').fill('Pool repairs');
  await expect(figure(page, 'Finds a month, about')).toHaveCount(0);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const answer = (name: string) => page.getByRole('radio', { name, exact: true });
  await answer('Relevant: find 1').click();
  await answer('Relevant: find 2').click();
  // A second thought replaces the first.
  await answer('Not relevant: find 2').click();
  await expect(answer('Relevant: find 1')).toHaveAttribute('aria-checked', 'true');
  await expect(answer('Relevant: find 2')).toHaveAttribute('aria-checked', 'false');
  await expect(answer('Not relevant: find 2')).toHaveAttribute('aria-checked', 'true');
  const marked = page.getByText('Claude scores this search’s finds by 2 finds you marked.');
  await expect(marked).toBeVisible();
  await button('Save search').click();

  const search = page.getByRole('region', { name: 'Pools' });
  // The pause is answered only once the edit page is open, which stays.
  const pausing = Promise.withResolvers<void>();
  await page.route(url => url.searchParams.has('/pause'), async route => {
    await pausing.promise;
    await route.continue();
  });
  await search.getByRole('button', { name: 'Pause Pools' }).click();
  await search.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(marked).toBeVisible();
  const edited = new URL(page.url()).pathname;
  const loaded = page.waitForResponse(response => response.url().includes('/__data.json'));
  pausing.resolve();
  expect(new URL((await loaded).url()).pathname).toBe(`${edited}/__data.json`);
  await expect(marked).toBeVisible();
  await button('Clear your marks').click();
  await button('Save changes').click();
  await search.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(marked).toHaveCount(0);
});

test.describe('a draft of the pain points', () => {
  test.use({ allowedStatuses: [400, 422] });

  test('comes from the offer and its audience, then with them makes the phrases, and the saved search keeps both', async ({ page }) => {
    await signInByLink(page, email('searches-pain-points'), 'new account');
    await page.goto('/settings/keys');
    for (const provider of ['Perplexity', 'Anthropic (Claude)']) await saveKey(page, provider);
    await page.goto('/app/searches/new');
    const pains = page.getByLabel('Pain points it solves');
    const phrases = page.getByLabel('Phrases a buyer would write');
    await page.getByLabel('Search name').fill('Pools');
    await page.getByLabel('What you sell and where').fill('Custom pools');
    await page.getByRole('button', { name: 'Draft pain points' }).click();
    await expect(page.getByText('Say whose posts count.')).toBeVisible();
    await page.getByLabel('Who it is for').fill('Homeowners');
    await page.getByRole('button', { name: 'Draft pain points' }).click();
    await expect(pains).toHaveValue(PAIN_POINTS.join('\n'));
    await expect(pains).toBeFocused();
    await page.getByLabel('What you sell and where').fill(DECLINED_OFFER);
    await page.getByRole('button', { name: 'Draft pain points' }).click();
    // No field is wrong, so the page says only what Claude did.
    await expect(page.getByRole('alert')).toHaveText([/^Claude could not draft pain points for this offer\./]);
    await page.getByLabel('What you sell and where').fill('Custom pools');
    await expect(phrases).toHaveValue('');
    await page.getByRole('button', { name: 'Draft phrases' }).click();
    await expect(phrases).toHaveValue(/^who builds pools a\n/);
    await expect(phrases).toBeFocused();
    await page.getByRole('button', { name: 'Save search', exact: true }).click();
    await page.getByRole('link', { name: 'Edit Pools' }).click();
    await expect(page.getByLabel('Who it is for')).toHaveValue('Homeowners');
    await expect(pains).toHaveValue(PAIN_POINTS.join('\n'));
  });
});

test('say how you charge and your smallest budgets in any unit, and the saved search keeps them', async ({ page }) => {
  await signInByLink(page, email('searches-budget'), 'new account');
  await page.goto('/settings/keys');
  for (const provider of ['Perplexity', 'Anthropic (Claude)']) await saveKey(page, provider);
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Sites');
  await page.getByLabel('What you sell and where').fill('Websites for small shops, remote');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('need a website');
  await page.getByRole('radio', { name: 'Every month, with the build free' }).check();
  const budgets = page.getByLabel('Smallest budgets you take');
  await budgets.fill('$100 per month\n$50');
  await page.getByRole('button', { name: 'Save search', exact: true }).click();
  await expect(page.getByText('Write “$50” as an amount and its unit, such as $50 per design.')).toBeVisible();
  await expect(budgets).toHaveValue('$100 per month\n$50');
  await expect(page.getByRole('radio', { name: 'Every month, with the build free' })).toBeChecked();
  await budgets.fill('100/month\n$50 a design');
  await page.getByRole('button', { name: 'Save search', exact: true }).click();
  await page.getByRole('link', { name: 'Edit Sites' }).click();
  await expect(budgets).toHaveValue('$100 per month\n$50 per design');
  await expect(page.getByRole('radio', { name: 'Every month, with the build free' })).toBeChecked();
});

test('an error while a search is built keeps what was typed, with a reference', async ({ page, browserProblems }) => {
  await signInByLink(page, email('searches-error'), 'new account');
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('need a pool');
  await page.getByRole('checkbox', { name: 'LinkedIn posts' }).uncheck();
  // The connection drops while the form is on its way.
  await page.route('**/app/searches/new?/preview', route => route.abort());
  const preview = page.getByRole('button', { name: 'Preview this search' });
  await preview.click();
  const alert = page.getByRole('alert');
  await expect(alert).toHaveText(/^Something went wrong\. Nothing you typed was lost, so try again\. Reference: [0-9a-f-]{36}$/);
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(page.getByRole('checkbox', { name: 'LinkedIn posts' })).not.toBeChecked();
  browserProblems.length = 0;
  // With the connection back, the next answer takes the error's place.
  await page.unroute('**/app/searches/new?/preview');
  await preview.click();
  await expect(alert.filter({ hasText: 'Something went wrong' })).toHaveCount(0);
  await expect(alert.first()).toBeVisible();
});

test('an error that comes once the user has gone to another page is shown there', async ({ page, browserProblems }) => {
  await signInByLink(page, email('searches-error-moved'), 'new account');
  await page.goto('/app/searches');
  await page.getByRole('link', { name: 'Build your first one' }).click();
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('need a pool');
  const drop = Promise.withResolvers<void>();
  await page.route('**/app/searches/new?/preview', async route => {
    await drop.promise;
    await route.abort();
  });
  await page.getByRole('button', { name: 'Preview this search' }).click();
  await page.goBack();
  await expect(page.getByRole('link', { name: 'Build your first one' })).toBeVisible();
  drop.resolve();
  await expect(page.getByText(/Reference: [0-9a-f-]{36}/)).toBeVisible();
  browserProblems.length = 0;
});

test('build a search, watch its estimate, then edit, pause, resume and delete it', async ({ page }) => {
  await signInByLink(page, email('searches'), 'new account');
  await page.getByRole('link', { name: 'Searches', exact: true }).click();
  await page.getByRole('link', { name: 'Build your first one' }).click();
  await expect(page.getByText('No search engine has a key.')).toBeVisible();

  await page.goto('/settings/keys');
  await saveKey(page, 'Perplexity');
  await saveKey(page, 'Brave');
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools for homeowners in Austin, Texas');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder\nneed a pool builder\n\nNeed a  pool builder');
  await expect(page.getByText('2 of at most 20.')).toBeVisible();

  // Two phrases once a day, on one engine that searches social, job and forum sites in a call each.
  await expect(figure(page, 'Runs a month')).toHaveText('30');
  await expect(figure(page, 'On your Perplexity key')).toHaveText('180');
  await page.getByLabel('Search again').selectOption('Every hour');
  await expect(figure(page, 'On your Perplexity key')).toHaveText('4,320');
  // Brave takes a call for each of the two platforms' sites.
  for (const platform of ['LinkedIn posts', 'Job and gig boards', 'Forums and Q&A sites']) await page.getByRole('checkbox', { name: platform }).uncheck();
  await page.getByRole('checkbox', { name: /^Brave/ }).check();
  await expect(figure(page, 'On your Brave key')).toHaveText('2,880');
  await expect(figure(page, 'Paid searches a month')).toHaveText('5,760');

  // A preview needs Claude's key too, and says so where it is asked for.
  await page.getByRole('button', { name: 'Preview this search' }).click();
  const previewAlert = page.getByRole('group', { name: '5. Preview and rate' }).getByRole('alert');
  await expect(previewAlert).toHaveText('Save your Anthropic (Claude) key in Provider keys first.');
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');

  // Claude scores every find, so the search is kept back, as typed, until its key is there.
  await page.getByRole('button', { name: 'Save search' }).click();
  // The save's answer takes the place of the preview's, which says the same.
  await expect(previewAlert).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveText('Save your Anthropic (Claude) key in Provider keys first.');
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(page.getByRole('checkbox', { name: 'LinkedIn posts' })).not.toBeChecked();
  await page.goto('/settings/keys');
  await saveKey(page, 'Anthropic (Claude)');

  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools for homeowners in Austin, Texas');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder');
  // Enter in a field saves; it never drafts over the phrases.
  await page.getByLabel('Search name').press('Enter');
  await expect(page).toHaveURL(/\/app\/searches$/);
  const search = page.getByRole('region', { name: 'Pools' });
  await expect(search.getByText('Every day. 1 phrase.')).toBeVisible();
  await search.getByRole('button', { name: 'Pause Pools' }).click();
  await expect(search.getByText('Paused. 1 phrase.')).toBeVisible();

  await search.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(page.getByLabel('Phrases a buyer would write')).toHaveValue('looking for a pool builder');
  await page.getByLabel('Lowest score to show').fill('');
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder\nneed a pool');
  await page.getByLabel('Lowest score to show').fill('85');
  await expect(page.getByRole('radio', { name: 'A service people hire you for' })).toBeChecked();
  await page.getByRole('radio', { name: 'A product people buy' }).check();
  await expect(page.getByText('For product buyers, pick social sites, forums and the open web.')).toBeVisible();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(search.getByText('Paused. 2 phrases.')).toBeVisible();
  await search.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(page.getByLabel('Lowest score to show')).toHaveValue('85');
  await expect(page.getByRole('radio', { name: 'A product people buy' })).toBeChecked();
  await page.getByRole('link', { name: 'Back to your searches' }).click();

  await search.getByRole('button', { name: 'Resume Pools' }).click();
  await expect(search.getByText('Every day. 2 phrases.')).toBeVisible();
  await search.getByRole('button', { name: 'Delete Pools' }).click();
  await expect(search.getByText('Delete it? Its finds stay.')).toBeFocused();
  await search.getByRole('button', { name: 'Keep Pools' }).click();
  await expect(search.getByRole('button', { name: 'Delete Pools' })).toBeFocused();
  await search.getByRole('button', { name: 'Delete Pools' }).click();
  await search.getByRole('button', { name: 'Yes, delete Pools' }).click();
  await expect(page.getByText('No searches yet.')).toBeVisible();
});

test.describe('in São Paulo', () => {
  test.use({ timezoneId: 'America/Sao_Paulo' });

  test('have a search email its finds each week at a time on the user’s clocks, then pause and resume its emails', async ({ page }) => {
    await signInByLink(page, email('searches-emails'), 'new account');
    await page.goto('/settings/keys');
    await saveKey(page, 'Perplexity');
    await saveKey(page, 'Anthropic (Claude)');
    await page.goto('/app/searches/new');
    await page.getByLabel('Search name').fill('Pools');
    await page.getByLabel('What you sell and where').fill('Custom pools');
    await fillAudience(page);
    await page.getByLabel('Phrases a buyer would write').fill('need a pool');
    const [day, hour, zone] = [page.getByRole('combobox', { name: 'Day' }), page.getByRole('combobox', { name: 'Hour' }), page.getByRole('combobox', { name: 'Time zone' })];
    await page.getByLabel('Email me new finds').selectOption('Every hour');
    await expect(hour).toBeHidden();
    await page.getByLabel('Email me new finds').selectOption('Every day');
    await expect(hour).toBeVisible();
    await expect(day).toBeHidden();
    await expect(zone).toHaveValue('America/Sao_Paulo');
    await page.getByLabel('Email me new finds').selectOption('Every week');
    await day.selectOption('Friday');
    await hour.selectOption('5:00 PM');
    await page.getByRole('button', { name: 'Save search' }).click();

    const search = page.getByRole('region', { name: 'Pools' });
    await expect(search).toContainText('Emails new finds every Friday at 5:00 PM (America/Sao Paulo).');
    await search.getByRole('button', { name: 'Pause emails of Pools' }).click();
    await expect(search).toContainText('Emails paused. They came every Friday at 5:00 PM (America/Sao Paulo).');
    await search.getByRole('button', { name: 'Resume emails of Pools' }).click();
    await expect(search).toContainText('Emails new finds every Friday');
    await search.getByRole('link', { name: 'Edit Pools' }).click();
    await expect(day).toHaveValue('5');
    await expect(hour).toHaveValue('17');
  });
});

test('says to pick again when a platform on the page is no longer one, and keeps what was typed', async ({ page }) => {
  await signInByLink(page, email('unknown-platform'), 'new account');
  await page.goto('/settings/keys');
  await saveKey(page, 'Perplexity');
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell and where').fill('Custom pools for homeowners in Austin, Texas');
  await fillAudience(page);
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder');
  await page.getByRole('checkbox', { name: 'Reddit' }).evaluate(box => box.setAttribute('value', 'a-platform-of-before'));
  await page.getByRole('button', { name: 'Save search' }).click();
  await expect(page.getByText('Pick from the list.')).toBeVisible();
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(page.getByRole('checkbox', { name: 'LinkedIn posts' })).toBeChecked();
});
