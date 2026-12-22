import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';

// A link that is not a full address answers 400.
test.use({ allowedStatuses: [400] });

test('a new user fills in the business profile, corrects a link, goes on to a search, then deletes the profile', async ({ page, browserProblems }) => {
  await signInByLink(page, email('business'), 'new account');
  await page.getByRole('link', { name: 'Fill in your business profile' }).click();
  await page.getByLabel('Industry').fill('Custom pools');
  await page.getByLabel('Services you offer').fill('Gunite pools and spas');
  await page.getByLabel('Where you work').fill('Austin');
  await page.getByLabel('Links to past work').fill('pools.example/work');
  const save = page.getByRole('button', { name: 'Save business profile' });
  await save.click();
  await expect(page.getByLabel('Links to past work')).toHaveAccessibleDescription(/Write each link in full on its own line/);
  await expect(page.getByLabel('Industry')).toHaveValue('Custom pools');
  await page.getByLabel('Links to past work').fill('https://pools.example/work');
  await save.click();
  await expect(page.getByRole('status')).toHaveText('Saved. Build a search');
  await expect(page.getByLabel('Services you offer')).toHaveValue('Gunite pools and spas');
  // A save that fails takes the answer of the one before it away.
  await page.route('**/settings/business?/save', route => route.abort());
  const reported = page.waitForResponse('**/api/client-errors');
  await save.click();
  await expect(page.getByRole('alert')).toContainText('Nothing you typed was lost');
  await expect(page.getByRole('status')).toHaveCount(0);
  // The page tells the server of the error; leaving it before that is done would break the report off.
  await (await reported).finished();
  browserProblems.length = 0;
  await page.unroute('**/settings/business?/save');
  await page.reload();
  await expect(page.getByLabel('Services you offer')).toHaveValue('Gunite pools and spas');
  await expect(page.getByLabel('Links to past work')).toHaveValue('https://pools.example/work');

  await page.getByRole('link', { name: 'Back to your finds' }).click();
  await page.getByRole('link', { name: 'Build your first search' }).click();
  await expect(page).toHaveURL(/\/app\/searches\/new$/);

  await page.goto('/settings/business');
  await page.getByRole('button', { name: 'Delete business profile' }).click();
  await expect(page.getByText('Delete everything in your business profile?')).toBeFocused();
  await page.getByRole('button', { name: 'Keep business profile' }).click();
  await expect(page.getByRole('button', { name: 'Delete business profile' })).toBeFocused();
  await page.getByRole('button', { name: 'Delete business profile' }).click();
  await page.getByRole('button', { name: 'Yes, delete business profile' }).click();
  await expect(page.getByRole('status')).toContainText('Deleted.');
  await expect(page.getByLabel('Industry')).toHaveValue('');
});
