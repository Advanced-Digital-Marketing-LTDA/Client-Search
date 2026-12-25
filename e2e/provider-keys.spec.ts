import { randomUUID } from 'node:crypto';
import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';
import { saveKey } from './keys.js';

// The refused key answers 400.
test.use({ allowedStatuses: [400] });

// The suite's app runs as a self-hosted server, so every workspace saves its own keys.
test('save a provider key, never see it again, replace it, then remove it', async ({ page }) => {
  await signInByLink(page, email('keys'), 'new account');
  await page.getByRole('link', { name: 'Provider keys' }).click();
  await expect(page).toHaveURL(/\/settings\/keys$/);
  await expect(page.getByText('This server runs searches and AI on the keys you save here.')).toBeVisible();

  const perplexity = page.getByRole('region', { name: 'Perplexity' });
  await expect(perplexity.getByText('Off: no key saved.')).toBeVisible();
  await page.getByLabel('Perplexity API key', { exact: true }).fill('two words');
  await perplexity.getByRole('button', { name: 'Save Perplexity key' }).click();
  await expect(perplexity.getByText('Enter the API key with no spaces, as Perplexity shows it.')).toBeVisible();
  // The error stays with the form that was sent, though Bright Data has a field of the same name.
  await expect(page.getByRole('region', { name: 'Bright Data' }).getByText(/with no spaces/)).toHaveCount(0);

  const key = `pplx-${randomUUID()}`;
  await page.getByLabel('Perplexity API key', { exact: true }).fill(key);
  await perplexity.getByRole('button', { name: 'Save Perplexity key' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved the Perplexity key.');
  await expect(perplexity.getByText(/^On: key saved /)).toBeVisible();
  await expect(page.getByLabel('Perplexity API key', { exact: true })).toHaveValue('');
  expect(await page.content()).not.toContain(key);
  await page.reload();
  expect(await page.content()).not.toContain(key);

  const brightData = page.getByRole('region', { name: 'Bright Data' });
  await page.getByLabel('Bright Data API key', { exact: true }).fill(`bd-${randomUUID()}`);
  await page.getByLabel('Bright Data SERP API zone name', { exact: true }).fill('serp_api1');
  await brightData.getByRole('button', { name: 'Save Bright Data key' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved the Bright Data key.');
  await expect(brightData.getByText(/^On: key saved /)).toBeVisible();

  await page.getByLabel('Perplexity API key', { exact: true }).fill(`pplx-${randomUUID()}`);
  await perplexity.getByRole('button', { name: 'Replace Perplexity key' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved the Perplexity key.');

  await perplexity.getByRole('button', { name: 'Remove Perplexity key' }).click();
  await expect(page.getByRole('status')).toHaveText('Removed the Perplexity key.');
  await expect(perplexity.getByText('Off: no key saved.')).toBeVisible();
  await expect(perplexity.getByRole('button', { name: 'Remove Perplexity key' })).toHaveCount(0);
  await expect(brightData.getByText(/^On: key saved /)).toBeVisible();
});

test('pick a model and an effort for each kind of Claude’s work, and find them kept', async ({ page }) => {
  await signInByLink(page, email('models'), 'new account');
  await page.goto('/settings/keys');
  await expect(page.getByText('Save your Claude key below, then pick its models here.')).toBeVisible();
  await saveKey(page, 'Anthropic (Claude)');
  const models = page.getByRole('region', { name: 'Claude’s models' });
  const [reading, writing] = [models.getByRole('group', { name: 'Reading posts' }), models.getByRole('group', { name: 'Writing' })];
  await expect(writing.getByLabel('Model')).toHaveValue('claude-sonnet-5-6');
  await writing.getByLabel('Model').selectOption('Claude Haiku 5.5');
  await reading.getByLabel('Effort').selectOption('Medium');
  await models.getByRole('button', { name: 'Save Claude’s models' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved Claude’s models.');
  const kept = async () => {
    await expect(writing.getByLabel('Model')).toHaveValue('claude-haiku-5-5');
    await expect(writing.getByLabel('Effort')).toHaveValue('low');
    await expect(reading.getByLabel('Model')).toHaveValue('claude-haiku-5-5');
    await expect(reading.getByLabel('Effort')).toHaveValue('medium');
  };
  await kept();
  await page.reload();
  await kept();
});
