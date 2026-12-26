import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { email, signInByLink } from './accounts.js';
import { giveFinds, makeTasksDue, sendAlerts } from './finds.js';
import { expect, test } from './fixtures.js';
import { saveKey } from './keys.js';
import { linkPath, waitForMail } from './mail.js';

/** Opens the inbox and checks that it holds one find and, when given, not another. */
async function openInbox(page: Page, { holding, without }: { holding: string; without?: string }) {
  await page.goto('/app');
  await expect(page.getByRole('link', { name: holding, exact: true })).toBeVisible();
  if (without) await expect(page.getByRole('link', { name: without, exact: true })).toBeHidden();
}

test('a client gets its number of sales tasks a day, the best finds of its searches, in the app and in one email', async ({ page }) => {
  const user = email('clients');
  const [best, second, third] = Array.from({ length: 3 }, () => `Need a pool ${randomUUID()}`) as [string, string, string];
  await signInByLink(page, user, 'new account');
  await giveFinds(user, [best, second, third], { notified: true });
  await page.goto('/app');
  await page.getByRole('link', { name: 'Clients', exact: true }).click();
  await page.getByRole('link', { name: 'New client' }).click();
  await page.getByLabel('Client name').fill('Acme Pools');
  await page.getByRole('checkbox', { name: 'Pools, now sends its own alerts' }).check();
  await page.getByLabel('Sales tasks a day').fill('2');
  await page.getByLabel('Hour').selectOption({ index: 7 });
  await page.getByLabel('Time zone').selectOption('America/Sao_Paulo');
  await page.getByLabel('Email me the day’s tasks').check();
  await page.getByRole('button', { name: 'Save client' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Acme Pools');
  await expect(page.getByText('No tasks yet.')).toBeVisible();
  const clientPage = page.url();

  await makeTasksDue(user);
  await sendAlerts(user);
  const mail = await waitForMail(user, '2 sales tasks today: Acme Pools');
  for (const title of [best, second]) expect(mail.text).toContain(title);
  expect(mail.text).not.toContain(third);
  await page.reload();
  const tasks = page.getByRole('listitem').getByRole('heading', { level: 3 });
  await expect(tasks).toHaveText([best, second]);
  await tasks.first().getByRole('link').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(best);

  // What the user did is recorded for the client the find was a task for.
  await page.goBack();
  await page.getByRole('link', { name: `Mark done ${best}` }).click();
  await expect(page.getByRole('combobox', { name: 'Client', exact: true }).locator('option:checked')).toHaveText('Acme Pools');
  await page.getByLabel('What you did').selectOption('Comment');
  await page.getByLabel('Link to your own comment, bid or post').fill('https://example.com/post#mine');
  await page.getByRole('button', { name: 'Mark done', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  await expect(page.getByRole('region', { name: 'Done' })).toContainText('Comment for Acme Pools, just now.');
  await expect(page.getByRole('link', { name: 'Open yours' })).toHaveAttribute('href', 'https://example.com/post#mine');
  // Done for no client stays so, whichever client the find was a task for.
  await page.getByRole('combobox', { name: 'Client', exact: true }).selectOption('No client');
  await page.getByRole('button', { name: 'Save what you did' }).click();
  await expect(page.getByRole('region', { name: 'Done' })).toContainText('Comment, just now.');
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Client', exact: true }).locator('option:checked')).toHaveText('No client');
  await expect(page.getByLabel('What you did')).toHaveValue('comment');
  await expect(page.getByLabel('Link to your own comment, bid or post')).toHaveValue('https://example.com/post#mine');
  await page.goto(clientPage);
  await expect(page.getByRole('link', { name: `Mark done ${second}` })).toBeVisible();
  await expect(page.getByRole('link', { name: `Mark done ${best}` })).toBeHidden();
  await openInbox(page, { holding: second, without: best });
  await page.getByRole('navigation', { name: 'Lists of finds' }).getByRole('link', { name: 'Done', exact: true }).click();
  await page.getByRole('link', { name: best, exact: true }).click();
  await page.getByRole('button', { name: 'Undo: this is not done' }).click();
  await expect(page.getByRole('status')).toContainText('Not done any more.');
  await page.goto('/app?show=done');
  await expect(page.getByText('None done yet.')).toBeVisible();
  await openInbox(page, { holding: best });

  // The next picks take what is left, and say when that is too little.
  await page.goto('/app/clients');
  const client = page.getByRole('region', { name: 'Acme Pools' });
  await expect(client).toContainText('2 sales tasks a day at 7:00 AM');
  await expect(client).toContainText('From Pools.');

  await page.goto(linkPath(mail, '/email-alerts'));
  await page.getByRole('button', { name: 'Stop emails for “Acme Pools”' }).click();
  await expect(page.getByRole('status')).toContainText('“Acme Pools” sends you no emails.');
  await page.goto(clientPage);
  await page.getByRole('link', { name: 'Edit Acme Pools' }).click();
  await expect(page.getByLabel('Email me the day’s tasks')).not.toBeChecked();
  await expect(page.getByLabel('Sales tasks a day')).toHaveValue('2');
  await expect(page.getByLabel('Time zone')).toHaveValue('America/Sao_Paulo');
});

test('a search built for a client hides its own alerts, and deleting the client leaves the search', async ({ page }) => {
  const user = email('clients-delete');
  await signInByLink(page, user, 'new account');
  await giveFinds(user, []);
  await page.goto('/app/clients/new');
  await page.getByLabel('Client name').fill('Acme');
  await page.getByRole('button', { name: 'Save client' }).click();
  await page.getByRole('link', { name: 'Build one' }).click();
  await expect(page.getByRole('combobox', { name: 'Client', exact: true }).locator('option:checked')).toHaveText('Acme');
  await expect(page.getByLabel('Notify me')).toBeHidden();
  await page.getByRole('combobox', { name: 'Client', exact: true }).selectOption('None');
  await expect(page.getByLabel('Notify me')).toBeVisible();

  await page.goto('/app/clients');
  await page.getByRole('link', { name: 'Edit Acme' }).click();
  await page.getByRole('checkbox', { name: 'Pools' }).check();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('From Pools (paused).')).toBeVisible();
  await page.goto('/app/searches');
  await expect(page.getByRole('region', { name: 'Pools' })).toContainText('Finds the sales tasks of Acme.');

  await page.goto('/app/clients');
  await page.getByRole('button', { name: 'Delete Acme' }).click();
  await page.getByRole('button', { name: 'Keep Acme' }).click();
  await expect(page.getByRole('button', { name: 'Delete Acme' })).toBeFocused();
  await page.getByRole('button', { name: 'Delete Acme' }).click();
  await page.getByRole('button', { name: 'Yes, delete Acme' }).click();
  await expect(page.getByRole('status')).toContainText('Deleted.');
  await expect(page.getByText('No clients yet.')).toBeVisible();
  await page.goto('/app/searches');
  await expect(page.getByRole('region', { name: 'Pools' })).not.toContainText('Acme');
});

test('in stealth mode a client’s tasks wait for ordinary interactions, which its report lists beside the sales actions', async ({ page }) => {
  const user = email('stealth-clients');
  await signInByLink(page, user, 'new account');
  await giveFinds(user, ['Pool builder wanted'], { notified: true, subreddit: 'pools' });
  await page.goto('/settings/keys');
  for (const provider of ['Perplexity', 'Anthropic (Claude)']) await saveKey(page, provider);
  await page.goto('/app/communities');
  await page.getByRole('button', { name: 'Turn stealth mode on' }).click();
  await expect(page.getByRole('heading', { name: 'Stealth mode is on' })).toBeVisible();
  await page.getByLabel('Ordinary interactions before each sales reply in r/pools').fill('1');
  await page.getByRole('button', { name: 'Save the number for r/pools' }).click();
  await expect(page.getByRole('status')).toContainText('Saved: 1');
  await page.goto('/app/clients/new');
  await page.getByLabel('Client name').fill('Acme Pools');
  await page.getByRole('checkbox', { name: 'Pools, now sends its own alerts' }).check();
  await page.getByLabel('Email me the day’s tasks').check();
  await page.getByRole('button', { name: 'Save client' }).click();
  await expect(page.getByText('No tasks yet.')).toBeVisible();
  const clientPage = page.url();

  await makeTasksDue(user);
  await sendAlerts(user);
  expect((await waitForMail(user, 'Sales task: Pool builder wanted')).text).toContain('Stealth mode: do 1 ordinary interaction in r/pools before your next sales reply there.');
  await page.reload();
  await expect(page.getByText('Locked: 0 of 1 ordinary interactions done in r/pools')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open post Pool builder wanted' })).toBeHidden();
  const first = page.getByRole('region', { name: 'Take part first' });
  await expect(first).toContainText('0 of 1 ordinary interactions done.');
  await first.getByRole('link', { name: 'Find posts to answer in r/pools' }).click();
  await page.getByRole('button', { name: 'Get posts' }).click();
  await expect(page.getByRole('status')).toHaveText('2 new posts to answer.');
  await page.goto(clientPage);
  await expect(first.getByRole('listitem')).toHaveCount(1);
  await first.getByRole('link', { name: 'Mark them done in r/pools' }).click();

  const post = page.getByRole('article', { name: 'Pool wanted in Austin' });
  await expect(post.getByLabel('Client').locator('option:checked')).toHaveText('Acme Pools');
  await post.getByRole('button', { name: 'Mark done: Pool wanted in Austin' }).click();
  await expect(page.getByText('for Acme Pools, just now')).toBeVisible();
  await page.goto(clientPage);
  await expect(first).toBeHidden();
  await expect(page.getByText('Locked:')).toBeHidden();
  await expect(page.getByRole('link', { name: 'Open post Pool builder wanted' })).toBeVisible();
  await page.getByRole('link', { name: 'Mark done Pool builder wanted' }).click();
  await page.getByLabel('What you did').selectOption('Comment');
  await page.getByRole('button', { name: 'Mark done', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  await page.goto(clientPage);
  const reports = page.getByRole('region', { name: 'Monthly reports' });
  await expect(reports).toContainText('1 sales action and 1 ordinary interaction so far');
  await reports.getByRole('link').click();
  await expect(page.getByText('r/pools: 1 ordinary interaction, 1 sales action. Goal: 1 to 1')).toBeVisible();
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Subreddits and platforms', '1 sales action', '1 ordinary interaction']);
  await expect(page.getByRole('link', { name: 'Pool wanted in Austin', exact: true })).toHaveAttribute('href', 'https://www.reddit.com/r/pools/comments/0/');
});
