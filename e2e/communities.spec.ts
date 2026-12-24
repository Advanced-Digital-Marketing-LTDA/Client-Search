import { email, signInByLink } from './accounts.js';
import { giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';

test.use({ allowedStatuses: [400, 404] });

test('the communities finds come from show their rules, the replies made there and how much to take part first', async ({ page }) => {
  const user = email('communities');
  await signInByLink(page, user, 'new account');
  await page.goto('/app/communities');
  await expect(page.getByText('No communities yet.')).toBeVisible();
  await giveFinds(user, ['Pool builder wanted'], { subreddit: 'Pools' });
  await page.goto('/app');
  await page.getByRole('link', { name: 'Communities', exact: true }).click();
  const pools = page.getByRole('region', { name: 'r/pools' });
  await expect(pools).toContainText('No sales reply marked done yet.');
  await expect(pools.getByRole('link', { name: 'Read the rules of r/pools' })).toHaveAttribute('href', 'https://www.reddit.com/r/pools/about/rules/');
  const ratio = pools.getByLabel('Ordinary interactions before each sales reply in r/pools');
  await expect(ratio).toHaveValue('9');
  await ratio.fill('4');
  await pools.getByRole('button', { name: 'Save the number for r/pools' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved: 4 before each sales reply in r/pools.');
  // A refused number shows what is wrong in its own card only.
  await giveFinds(user, ['Spa builder wanted'], { subreddit: 'spas' });
  await page.reload();
  const spas = page.getByRole('region', { name: 'r/spas' });
  const other = spas.getByLabel('Ordinary interactions before each sales reply in r/spas');
  await other.evaluate(input => {
    input.removeAttribute('max');
  });
  await other.fill('51');
  await spas.getByRole('button', { name: 'Save the number for r/spas' }).click();
  await expect(page.getByRole('alert')).toHaveText('Use a whole number from 1 to 50.');
  await expect(spas.getByRole('alert')).toBeVisible();
  await expect(other).toHaveValue('51');
  await expect(ratio).toHaveValue('4');
  await spas.locator('input[name=community]').evaluate((input: HTMLInputElement) => {
    input.value = crypto.randomUUID();
  });
  await other.fill('6');
  await spas.getByRole('button', { name: 'Save the number for r/spas' }).click();
  await expect(page.getByRole('alert')).toHaveText('That community is not there any more.');
  // One that names no community at all shows both of its problems above the list.
  await page.reload();
  await spas.locator('input[name=community]').evaluate((input: HTMLInputElement) => {
    input.value = 'spas';
  });
  await other.evaluate(input => {
    input.removeAttribute('max');
  });
  await other.fill('51');
  await spas.getByRole('button', { name: 'Save the number for r/spas' }).click();
  await expect(page.getByRole('alert')).toHaveText('Pick a community from the list. Use a whole number from 1 to 50.');
  await page.reload();
  await expect(ratio).toHaveValue('4');

  await page.goto('/app');
  await page.getByRole('link', { name: 'Mark done Pool builder wanted' }).click();
  await page.getByLabel('What you did').selectOption('Comment');
  await page.getByRole('button', { name: 'Mark done', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  await page.goto('/app/communities');
  await expect(pools).toContainText('1 sales reply, the last just now.');
});
