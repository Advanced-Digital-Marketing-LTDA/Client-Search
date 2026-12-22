import type { Page } from '@playwright/test';
import { email, signInByLink } from './accounts.js';
import { giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';

const titles = (page: Page) => page.getByRole('list').getByRole('heading', { level: 2 });
const lists = (page: Page, name: string) => page.getByRole('navigation', { name: 'Lists of finds' }).getByRole('link', { name, exact: true });
/** Opens a list and waits for it, since the filters submit the list that shows. */
async function openList(page: Page, name: string) {
  await lists(page, name).click();
  await expect(lists(page, name)).toHaveAttribute('aria-current', 'page');
}

test('work through the inbox: narrow it, save and hide finds, open one and its post, and record how it went', async ({ page, context }) => {
  const address = email('finds');
  await signInByLink(page, address, 'new account');
  await expect(page.getByText('No finds yet. Your searches add them here as they run.')).toBeVisible();
  const [, postLink] = await giveFinds(address, ['Pool builder wanted', 'Deck builder wanted', 'Fence builder wanted']);
  await page.reload();
  await expect(titles(page)).toHaveText(['Pool builder wanted', 'Deck builder wanted', 'Fence builder wanted']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole('button', { name: 'Hide Pool builder wanted' }).click();
  await expect(page.getByRole('status')).toHaveText('Hidden. It is in the Hidden list.');
  await expect(titles(page)).toHaveText(['Deck builder wanted', 'Fence builder wanted']);
  await page.getByRole('button', { name: 'Save Fence builder wanted' }).click();
  await openList(page, 'Saved');
  await expect(titles(page)).toHaveText(['Fence builder wanted']);
  await openList(page, 'Hidden');
  // The list a button was pressed in stays open.
  await page.getByRole('button', { name: 'Unhide Pool builder wanted' }).click();
  await expect(page.getByText('None hidden.')).toBeVisible();
  await expect(lists(page, 'Hidden')).toHaveAttribute('aria-current', 'page');

  await openList(page, 'Inbox');
  await page.getByLabel('Lowest score').selectOption('90');
  await page.getByRole('button', { name: 'Show finds' }).click();
  await expect(page).toHaveURL(/score=90/);
  await expect(titles(page)).toHaveText(['Pool builder wanted']);

  // Resting on a find does not open it; its page does.
  await openList(page, 'New');
  await page.getByLabel('Lowest score').selectOption('');
  await page.getByRole('button', { name: 'Show finds' }).click();
  const deck = page.getByRole('link', { name: 'Deck builder wanted', exact: true });
  const asked: string[] = [];
  page.on('request', request => asked.push(request.url()));
  // Past the wait after which SvelteKit loads a link the pointer rests on.
  await page.clock.install();
  await deck.hover();
  await page.clock.runFor(1_000);
  expect(asked.filter(url => new URL(url).pathname.startsWith('/app/'))).toEqual([]);
  await page.reload();
  await expect(titles(page)).toHaveText(['Pool builder wanted', 'Deck builder wanted', 'Fence builder wanted']);
  await deck.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Deck builder wanted');
  // The post opens in a tab of its own, straight from the browser.
  await context.route(postLink!, route => route.fulfill({ contentType: 'text/html', body: '<title>The post</title>' }));
  const [post] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Open post on example.com' }).click()]);
  await expect(post).toHaveURL(postLink!);
  await post.close();

  await page.getByLabel('Where it stands').selectOption('Won');
  await page.getByLabel('Notes').fill('Signed on Monday');
  await page.getByLabel('Value won').fill('12,500');
  // Saving the find leaves what is typed below it alone.
  await page.getByRole('button', { name: 'Save this find' }).click();
  await expect(page.getByRole('button', { name: 'Unsave this find' })).toBeVisible();
  await expect(page.getByLabel('Where it stands')).toHaveValue('won');
  await page.getByRole('button', { name: 'Save your progress' }).click();
  await expect(page.getByRole('status')).toHaveText('Your changes are saved.');
  await page.getByRole('link', { name: 'Back to your finds' }).click();
  await openList(page, 'Won');
  await titles(page).getByRole('link', { name: 'Deck builder wanted' }).click();
  await expect(page.getByLabel('Notes')).toHaveValue('Signed on Monday');
  await expect(page.getByLabel('Value won')).toHaveValue('$12,500');
});

test('a list opened while a find is still being saved stays open and shows it', async ({ page }) => {
  const address = email('finds-moved');
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Pool builder wanted', 'Deck builder wanted']);
  await page.reload();
  let answer!: () => void;
  const held = new Promise<void>(resolve => (answer = resolve));
  await page.route(url => url.searchParams.has('/save'), async route => {
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Save Pool builder wanted' }).click();
  await openList(page, 'Saved');
  await expect(page.getByText('None saved yet.')).toBeVisible();
  answer();
  await expect(titles(page)).toHaveText(['Pool builder wanted']);
  await expect(page).toHaveURL(/show=saved$/);
});

test.describe('a refused change', () => {
  // A value that is not an amount answers 400.
  test.use({ allowedStatuses: [400] });

  test('to a find says what is wrong with the field and keeps what was typed', async ({ page }) => {
    const address = email('finds-refused');
    await signInByLink(page, address, 'new account');
    await giveFinds(address, ['Pool builder wanted']);
    await page.reload();
    await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
    await page.getByLabel('Notes').fill('Called twice');
    await page.getByLabel('Value won').fill('a lot');
    await page.getByRole('button', { name: 'Save your progress' }).click();
    await expect(page.getByLabel('Value won')).toHaveAccessibleDescription('Use an amount in dollars, such as 1,200 or 1200.50.');
    await page.getByRole('button', { name: 'Save this find' }).click();
    await expect(page.getByRole('button', { name: 'Unsave this find' })).toBeVisible();
    await expect(page.getByLabel('Notes')).toHaveValue('Called twice');
    await expect(page.getByLabel('Value won')).toHaveValue('a lot');
  });
});
