import type { Page } from '@playwright/test';
import { email, signInByLink } from './accounts.js';
import { giveFinds, giveReply } from './finds.js';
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
  await expect(page.getByText('No finds to work through. Your searches add new ones here as they run.')).toBeVisible();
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
  const [post] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Open post Deck builder wanted' }).click()]);
  await expect(post).toHaveURL(postLink!);
  await post.close();

  // One mark takes the place of the other.
  const [relevant, irrelevant] = [page.getByRole('radio', { name: 'Relevant', exact: true }), page.getByRole('radio', { name: 'Not relevant' })];
  await relevant.click();
  await expect(relevant).toHaveAttribute('aria-checked', 'true');
  // The arrow keys reach the other answer without giving it.
  await relevant.press('ArrowRight');
  await expect(irrelevant).toBeFocused();
  await expect(irrelevant).toHaveAttribute('aria-checked', 'false');
  await irrelevant.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Marked not relevant. Pools scores its next finds by it.');
  await expect(irrelevant).toHaveAttribute('aria-checked', 'true');
  await expect(relevant).toHaveAttribute('aria-checked', 'false');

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

test('the inbox keeps what pays too little apart, and puts the highest scores first when asked', async ({ page }) => {
  const address = email('finds-budget');
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Pool builder wanted', 'Cheap pool wanted', 'Fence builder wanted'], { low: ['Cheap pool wanted'] });
  await giveFinds(address, ['Best pool wanted']);
  await page.reload();
  await expect(titles(page)).toHaveCount(3);
  await page.getByLabel('Order').selectOption('Highest score first');
  await page.getByRole('button', { name: 'Show finds' }).click();
  await expect(page).toHaveURL(/order=score/);
  await expect(titles(page).last()).toHaveText('Fence builder wanted');
  await expect(page.getByText('1 hidden for low budget.')).toBeVisible();
  await page.getByRole('link', { name: 'Show it' }).click();
  await expect(titles(page)).toHaveText(['Cheap pool wanted']);
  await page.getByRole('button', { name: 'Save Cheap pool wanted' }).click();
  // Saved, it is no longer left out.
  await expect(page.getByText('Nothing here matches.')).toBeVisible();
  await page.getByRole('link', { name: 'Back to the others' }).click();
  await expect(titles(page)).toHaveCount(4);
});

test('the list shows every platform’s finds together, and one platform’s alone when picked', async ({ page }) => {
  const address = email('finds-platforms');
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Pool builder wanted'], { platform: 'reddit' });
  await giveFinds(address, ['Deck builder wanted'], { platform: 'linkedin' });
  await giveFinds(address, ['Fence builder wanted'], { platform: 'bluesky' });
  await page.reload();
  await expect(titles(page)).toHaveCount(3);
  for (const [platform, title] of [['LinkedIn posts', 'Deck builder wanted'], ['Bluesky', 'Fence builder wanted'], ['Reddit', 'Pool builder wanted']] as const) {
    await page.getByLabel('Platform').selectOption(platform);
    await page.getByRole('button', { name: 'Show finds' }).click();
    await expect(titles(page)).toHaveText([title]);
  }
  await page.getByLabel('Platform').selectOption('Threads');
  await page.getByRole('button', { name: 'Show finds' }).click();
  await expect(page.getByText('Nothing here matches.')).toBeVisible();
  await page.getByRole('link', { name: 'Show every find in this list' }).click();
  await expect(titles(page)).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a find names its platform as the filter does, in the list and on its own page', async ({ page }) => {
  const address = email('finds-platform-name');
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Logo designer wanted'], { platform: 'jobBoards' });
  await page.reload();
  await expect(page.getByText(/^Score 90 · Request · Job and gig boards · posted/)).toBeVisible();
  await page.getByRole('link', { name: 'Logo designer wanted', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Logo designer wanted');
  await expect(page.getByText(/^Score 90 · Request · Job and gig boards · posted/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open post Logo designer wanted' })).toHaveText('Open post');
});

test('an inbox whose only find pays too little says so', async ({ page }) => {
  const address = email('finds-only-low');
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Cheap pool wanted'], { low: ['Cheap pool wanted'] });
  await page.reload();
  await expect(page.getByText('Nothing here pays enough.')).toBeVisible();
  await page.getByRole('link', { name: 'Show it' }).click();
  await expect(titles(page)).toHaveText(['Cheap pool wanted']);
});

test('a reply idea shows on the find’s page with the links to past work, and stays there', async ({ page }) => {
  const address = email('finds-reply');
  await signInByLink(page, address, 'new account');
  const [link, spa] = await giveFinds(address, ['Pool builder wanted', 'Spa repair wanted']);
  await page.goto('/settings/business');
  await page.getByLabel('Industry').fill('Pools');
  await page.getByLabel(/^Services/).fill('Gunite pools');
  await page.getByLabel(/past work/i).fill('https://pools.example/work');
  await page.getByRole('button', { name: 'Save business profile' }).click();
  await expect(page.getByRole('status')).toBeVisible();
  await page.goto('/app');
  await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
  const card = page.getByRole('region', { name: 'Reply idea' });
  const button = card.getByRole('button', { name: 'Write a reply idea' });
  await expect(button).toBeVisible();
  await giveReply(address, link!, 'Ask who pulls the permit.');
  // What is typed below, and the focus on it, are left alone when the reply comes.
  await page.route('**/app/finds/*?/reply', async route => {
    await page.getByLabel('Notes').pressSequentially('Called');
    await route.continue();
  });
  await button.click();
  await expect(card.getByText('Ask who pulls the permit.')).toBeVisible();
  await expect(card.getByRole('link', { name: 'https://pools.example/work' })).toHaveAttribute('href', 'https://pools.example/work');
  await expect(button).toBeHidden();
  await expect(page.getByLabel('Notes')).toBeFocused();
  await expect(page.getByLabel('Notes')).toHaveValue('Called');
  await page.reload();
  await expect(card.getByText('Ask who pulls the permit.')).toBeVisible();
  await page.unroute('**/app/finds/*?/reply');

  // Whoever stays on the button, which goes, is taken to the reply.
  await page.goto('/app');
  await page.getByRole('link', { name: 'Spa repair wanted', exact: true }).click();
  await expect(button).toBeVisible();
  await giveReply(address, spa!, 'Ask how old the pump is.');
  await button.press('Enter');
  await expect(card.getByText('Ask how old the pump is.')).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Reply idea' })).toBeFocused();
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

/** Signs in a new user and opens a find of theirs that was marked as contacted before finds could be marked done. */
async function openContacted(page: Page, user: string) {
  const address = email(user);
  await signInByLink(page, address, 'new account');
  await giveFinds(address, ['Pool builder wanted'], { status: 'contacted' });
  await page.goto('/app?show=done');
  await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
}

test('a find marked as contacted before finds could be marked done keeps that until it is changed', async ({ page }) => {
  await openContacted(page, 'contacted');
  const stands = page.getByLabel('Where it stands');
  await expect(stands).toHaveValue('contacted');
  await page.getByLabel('Notes (optional)').fill('Call on Monday');
  await page.getByRole('button', { name: 'Save your progress' }).click();
  await expect(page.getByRole('status')).toHaveText('Your changes are saved.');
  await page.reload();
  await expect(stands).toHaveValue('contacted');
  await stands.selectOption('Won');
  await page.getByRole('button', { name: 'Save your progress' }).click();
  await expect(page.getByRole('status')).toHaveText('Your changes are saved.');
  await expect(stands.getByRole('option', { name: 'Contacted' })).toHaveCount(0);
});

test('a find marked as contacted before and then marked done can still have its progress saved', async ({ page }) => {
  await openContacted(page, 'contacted-done');
  await page.getByLabel('What you did').selectOption('Comment');
  await page.getByRole('button', { name: 'Mark done' }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  await expect(page.getByLabel('Where it stands')).toHaveValue('opened');
  await page.getByLabel('Notes (optional)').fill('Call on Monday');
  await page.getByRole('button', { name: 'Save your progress' }).click();
  await expect(page.getByRole('status')).toHaveText('Your changes are saved.');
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

  test('to what was done says what is wrong with the link and keeps what was typed', async ({ page }) => {
    const address = email('done-refused');
    await signInByLink(page, address, 'new account');
    await giveFinds(address, ['Pool builder wanted']);
    await page.reload();
    await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
    const [type, link] = [page.getByLabel('What you did'), page.getByLabel('Link to your own')];
    await type.selectOption('Bid');
    await link.fill('https://localhost/mine');
    await page.getByRole('button', { name: 'Mark done' }).click();
    await expect(link).toHaveAccessibleDescription(/^Use the full link, starting with https:\/\//);
    await expect(link).toHaveValue('https://localhost/mine');
    await expect(type).toHaveValue('bid');
    await expect(page.getByRole('heading', { name: 'Mark done' })).toBeVisible();
  });
});

test.describe('a refused reply idea', () => {
  // A value that is not an amount answers 400, and a reply idea without a Claude key 409.
  test.use({ allowedStatuses: [400, 409] });

  test('says why in its own card, leaves the other forms their answers, and is given up by who leaves', async ({ page, browserProblems }) => {
    const address = email('finds-late');
    await signInByLink(page, address, 'new account');
    await giveFinds(address, ['Pool builder wanted']);
    await page.reload();
    await page.getByRole('link', { name: 'Pool builder wanted', exact: true }).click();
    const card = page.getByRole('region', { name: 'Reply idea' });
    let answer!: () => void;
    const hold = () => new Promise<void>(resolve => (answer = resolve));
    let held = hold();
    await page.route('**/app/finds/*?/reply', async route => {
      await held;
      await route.continue();
    });
    await card.getByRole('button', { name: 'Write a reply idea' }).click();
    await expect(card.getByRole('button', { name: 'Writing the reply idea…' })).toBeDisabled();
    await page.getByLabel('Value won').fill('a lot');
    await page.getByRole('button', { name: 'Save your progress' }).click();
    const wrong = 'Use an amount in dollars, such as 1,200 or 1200.50.';
    await expect(page.getByLabel('Value won')).toHaveAccessibleDescription(wrong);
    answer();
    await expect(card.getByRole('alert')).toHaveText('Save your Claude key in Provider keys first.');
    await expect(page.getByLabel('Value won')).toHaveAccessibleDescription(wrong);

    held = hold();
    const again = card.getByRole('button', { name: 'Write a reply idea' });
    await expect(again).toBeEnabled();
    await again.click();
    await page.getByRole('link', { name: 'Back to your finds' }).click();
    await expect(page.getByRole('heading', { name: 'Pool builder wanted' })).toBeVisible();
    await expect.poll(() => browserProblems.splice(0)).toEqual([expect.stringMatching(/^request failed: POST .*\?\/reply net::ERR_ABORTED$/)]);
    answer();
  });
});
