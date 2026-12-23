import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';

// A search with nothing filled in answers 400, and one with no key 409.
test.use({ allowedStatuses: [400, 409] });

async function saveKey(page: Page, provider: string) {
  await page.getByLabel(`${provider} API key`, { exact: true }).fill(`key-${randomUUID()}`);
  await page.getByRole('button', { name: `Save ${provider} key` }).click();
  await expect(page.getByRole('status')).toHaveText(`Saved the ${provider} key.`);
}

/** A figure of the estimate card, by its label. */
const figure = (page: Page, label: string) => page.getByRole('region', { name: 'Monthly estimate' }).locator('div', { has: page.getByText(label, { exact: true }) }).getByRole('definition');

// The suite's app runs as a self-hosted server, so every workspace saves its own keys.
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
  await page.getByLabel('What you sell, to whom and where').fill('Custom pools for homeowners in Austin, Texas');
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder\nneed a pool builder\n\nNeed a  pool builder');
  await expect(page.getByText('2 of at most 20.')).toBeVisible();

  // Two phrases once a day, on one engine that takes every platform in one call.
  await expect(figure(page, 'Runs a month')).toHaveText('30');
  await expect(figure(page, 'On your Perplexity key')).toHaveText('60');
  await page.getByLabel('Search again').selectOption('Every hour');
  await expect(figure(page, 'On your Perplexity key')).toHaveText('1,440');
  // Brave takes a call for each of the two platforms' sites.
  for (const platform of ['LinkedIn posts', 'Job and gig boards', 'Forums and Q&A sites']) await page.getByRole('checkbox', { name: platform }).uncheck();
  await page.getByRole('checkbox', { name: /^Brave/ }).check();
  await expect(figure(page, 'On your Brave key')).toHaveText('2,880');
  await expect(figure(page, 'Paid searches a month')).toHaveText('4,320');

  // Claude scores every find, so the search is kept back, as typed, until its key is there.
  await page.getByRole('button', { name: 'Save search' }).click();
  await expect(page.getByRole('alert')).toHaveText('Save your Anthropic (Claude) key in Provider keys first.');
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(page.getByRole('checkbox', { name: 'LinkedIn posts' })).not.toBeChecked();
  await page.goto('/settings/keys');
  await saveKey(page, 'Anthropic (Claude)');

  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell, to whom and where').fill('Custom pools for homeowners in Austin, Texas');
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
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(search.getByText('Paused. 2 phrases.')).toBeVisible();
  await search.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(page.getByLabel('Lowest score to show')).toHaveValue('85');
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

test('says to pick again when a platform on the page is no longer one, and keeps what was typed', async ({ page }) => {
  await signInByLink(page, email('unknown-platform'), 'new account');
  await page.goto('/settings/keys');
  await saveKey(page, 'Perplexity');
  await page.goto('/app/searches/new');
  await page.getByLabel('Search name').fill('Pools');
  await page.getByLabel('What you sell, to whom and where').fill('Custom pools for homeowners in Austin, Texas');
  await page.getByLabel('Phrases a buyer would write').fill('looking for a pool builder');
  await page.getByRole('checkbox', { name: 'Reddit' }).evaluate(box => box.setAttribute('value', 'a-platform-of-before'));
  await page.getByRole('button', { name: 'Save search' }).click();
  await expect(page.getByText('Pick from the list.')).toBeVisible();
  await expect(page.getByLabel('Search name')).toHaveValue('Pools');
  await expect(page.getByRole('checkbox', { name: 'LinkedIn posts' })).toBeChecked();
});
