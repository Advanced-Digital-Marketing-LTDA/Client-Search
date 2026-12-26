import { email, signInByLink } from './accounts.js';
import { giveFinds, givePosts } from './finds.js';
import { expect, test } from './fixtures.js';
import { saveKey } from './keys.js';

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
  // Another subreddit has a card and a number of its own.
  await giveFinds(user, ['Spa builder wanted'], { subreddit: 'spas' });
  await giveFinds(user, ['Tile layer wanted'], { onX: true });
  await page.reload();
  const spas = page.getByRole('region', { name: 'r/spas' });
  await expect(spas.getByRole('link', { name: 'Find posts to answer in r/spas' })).toBeVisible();
  await expect(spas.getByLabel('Ordinary interactions before each sales reply in r/spas')).toHaveValue('9');
  await expect(ratio).toHaveValue('4');
  // A refused number shows what is wrong in its own card only.
  const onX = page.getByRole('region', { name: 'X', exact: true });
  const other = onX.getByLabel('Ordinary interactions before each sales reply on X');
  await other.evaluate(input => {
    input.removeAttribute('max');
  });
  await other.fill('51');
  await onX.getByRole('button', { name: 'Save the number for X' }).click();
  await expect(page.getByRole('alert')).toHaveText('Use a whole number from 1 to 50.');
  await expect(onX.getByRole('alert')).toBeVisible();
  await expect(other).toHaveValue('51');
  await expect(ratio).toHaveValue('4');
  await onX.locator('input[name=platform]').evaluate((input: HTMLInputElement) => {
    input.value = 'quora.com';
  });
  await other.fill('6');
  await onX.getByRole('button', { name: 'Save the number for X' }).click();
  await expect(page.getByRole('alert')).toHaveText('That community is not there any more.');
  // One that names no platform at all shows both of its problems above the list.
  await page.reload();
  await onX.locator('input[name=platform]').evaluate((input: HTMLInputElement) => {
    input.value = 'spas';
  });
  await other.evaluate(input => {
    input.removeAttribute('max');
  });
  await other.fill('51');
  await onX.getByRole('button', { name: 'Save the number for X' }).click();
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

test('a keyword typed for one community is not used in the next one', async ({ page }) => {
  const user = email('keyword');
  await signInByLink(page, user, 'new account');
  const [first] = await givePosts(user, ['https://www.linkedin.com/groups/1', 'https://www.linkedin.com/groups/2']);
  await page.goto(`/app/communities/${first}`);
  const keyword = page.getByLabel('Keyword (optional)');
  await keyword.fill('tiles');
  await page.getByRole('button', { name: /^Not for me/ }).click();
  await expect(page.getByRole('status')).toHaveText('Taken off your list.');
  await expect(keyword).toHaveValue('tiles');
  await page.getByRole('link', { name: '1 in LinkedIn group 2' }).click();
  await expect(page.getByRole('heading', { name: 'Take part in LinkedIn group 2' })).toBeVisible();
  await expect(keyword).toHaveValue('');
});

test('in stealth mode a find is locked until its user took part in the community', async ({ page }) => {
  const user = email('stealth');
  await signInByLink(page, user, 'new account');
  await giveFinds(user, ['Pool builder wanted', 'Pool plaster wanted'], { subreddit: 'pools' });
  await page.goto('/settings/keys');
  for (const provider of ['Perplexity', 'Anthropic (Claude)']) await saveKey(page, provider);
  await page.goto('/app/communities');
  await page.getByRole('button', { name: 'Turn stealth mode on' }).click();
  await expect(page.getByRole('heading', { name: 'Stealth mode is on' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Stealth mode is now on.');
  await page.getByLabel('Ordinary interactions before each sales reply in r/pools').fill('2');
  await page.getByRole('button', { name: 'Save the number for r/pools' }).click();
  await expect(page.getByRole('status')).toContainText('Saved: 2');

  await page.goto('/app');
  const listed = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Pool builder wanted' }) });
  await expect(listed).toContainText('Locked: 0 of 2 ordinary interactions done in r/pools');
  await expect(page.getByRole('link', { name: /^(Open post|Mark done)/ })).toHaveCount(0);
  await listed.getByRole('link', { name: 'Take part in r/pools first' }).click();
  await expect(page.getByRole('heading', { name: 'Take part in r/pools' })).toBeVisible();
  await page.goto('/app');
  await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
  const instead = page.getByRole('region', { name: 'The post' }).getByRole('link', { name: 'Take part in r/pools first' });
  await expect(instead).toBeVisible();
  await expect(page.getByRole('region', { name: 'Mark done' })).toBeHidden();
  const locked = page.getByRole('region', { name: 'Locked by stealth mode' });
  await expect(locked).toContainText('You have done 0 of the 2 ordinary interactions');
  await expect(page.getByRole('button', { name: 'Write a reply idea' })).toBeHidden();
  const find = page.url();
  await instead.click();
  await expect(page.getByText('No posts yet.')).toBeVisible();
  await page.getByLabel('Keyword (optional)').fill('tiles');
  await page.getByRole('button', { name: 'Get posts' }).click();
  await expect(page.getByRole('status')).toHaveText('2 new posts about “tiles” to answer.');
  // The same posts are found again.
  await page.getByRole('button', { name: 'Get posts' }).click();
  await expect(page.getByRole('status')).toHaveText('No new posts about “tiles” to answer this time. Try another keyword, or leave it empty for random posts.');

  const [first, second] = [page.getByRole('article', { name: 'Pool wanted in Austin' }), page.getByRole('article', { name: 'Pool tiles for sale' })];
  await expect(first.getByRole('link', { name: 'Open post Pool wanted in Austin' })).toHaveAttribute('href', 'https://www.reddit.com/r/pools/comments/0/');
  const link = first.getByLabel('Link to yours (optional)');
  await link.evaluate(input => input.setAttribute('type', 'text'));
  await link.fill('my comment');
  await first.getByRole('button', { name: 'Mark done: Pool wanted in Austin' }).click();
  await expect(first.getByRole('alert')).toContainText('Use the full link');
  await expect(link).toHaveAccessibleDescription(/Use the full link/);
  await expect(first.getByLabel('What you did')).toHaveAccessibleDescription('');
  await link.fill('https://www.reddit.com/r/pools/comments/0/mine');
  await first.getByRole('button', { name: 'Mark done: Pool wanted in Austin' }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  await expect(page.getByText('1 of 2 ordinary interactions done in r/pools.')).toBeVisible();
  // The keyword stays for the next search, which would be a random one without it.
  await expect(page.getByLabel('Keyword (optional)')).toHaveValue('tiles');
  await expect(page.getByRole('link', { name: 'Open yours on Pool wanted in Austin' })).toHaveAttribute('href', 'https://www.reddit.com/r/pools/comments/0/mine');
  await second.getByRole('button', { name: 'Mark done: Pool tiles for sale' }).click();
  await expect(page.getByText('2 of 2 ordinary interactions done in r/pools. You can reply to sell there now.')).toBeVisible();
  await expect(page.getByText('Nothing left to answer.')).toBeVisible();

  await page.getByRole('link', { name: 'Go to your finds' }).click();
  await expect(listed).toContainText('2 of 2 ordinary interactions done in r/pools');
  await expect(listed.getByRole('link', { name: 'Open post on' })).toHaveAttribute('href', /^https:/);
  await page.goto(find);
  await expect(page.getByRole('button', { name: 'Write a reply idea' })).toBeVisible();
  await page.goto('/app/communities');
  await page.getByRole('link', { name: 'Find posts to answer in r/pools' }).click();
  await page.getByRole('button', { name: 'Undo Pool tiles for sale' }).click();
  await expect(second).toBeVisible();
  await second.getByRole('button', { name: 'Not for me: Pool tiles for sale' }).click();
  await expect(page.getByRole('status')).toHaveText('Taken off your list.');
  await page.goto(find);
  await expect(locked).toContainText('You have done 1 of the 2');
});
