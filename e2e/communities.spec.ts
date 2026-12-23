import { email, signInByLink } from './accounts.js';
import { giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';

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
