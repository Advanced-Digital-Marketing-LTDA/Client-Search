import { single } from '../src/lib/server/db/rows.js';
import { email, signInByLink } from './accounts.js';
import { endMonth, giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';

test('what is done for a client becomes its report of the month, to download and to share by a link', async ({ page, browser }) => {
  const user = email('reports');
  await signInByLink(page, user, 'new account');
  const post = single(await giveFinds(user, ['Pool builder wanted']));
  await page.goto('/app/clients/new');
  await page.getByLabel('Client name').fill('Acme Pools');
  await page.getByRole('button', { name: 'Save client' }).click();
  await expect(page.getByText('Mark what you do for Acme Pools as done')).toBeVisible();
  const clientPage = page.url();

  await page.goto('/app');
  await page.getByRole('link', { name: 'Mark done Pool builder wanted' }).click();
  await page.getByLabel('What you did').selectOption('Bid');
  await page.getByRole('combobox', { name: 'Client', exact: true }).selectOption('Acme Pools');
  await page.getByLabel('Link to your own comment, bid or post').fill('https://example.com/bid');
  await page.getByRole('button', { name: 'Mark done', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Marked done.');
  const findPage = page.url();
  await page.goto(clientPage);
  const reports = page.getByRole('region', { name: 'Monthly reports' });
  await expect(reports).toContainText('1 sales action so far');
  await reports.getByRole('link').click();
  await expect(page.getByText('So far. It becomes final once the month is over')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Make a link' })).toBeHidden();

  await endMonth(user);
  await page.goto(findPage);
  await expect(page.getByText('It is in the final report of Acme Pools, so it stays as it is.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo: this is not done' })).toBeHidden();
  await page.goto(clientPage);
  await reports.getByRole('link').click();
  await expect(page.getByText('Final. Nothing in it changes any more.')).toBeVisible();
  // Fetched through the page's session, as in the privacy spec: a browser download skips the suite's X-Forwarded-For header.
  const download = async (name: string) => (await page.request.get(String(await page.getByRole('link', { name }).getAttribute('href')))).body();
  const pdf = await download('Download as PDF');
  expect(pdf.toString('latin1')).toContain(`(${post})`);
  expect((await download('Download as CSV')).toString()).toContain(`"Pool builder wanted","${post}","https://example.com/bid"`);

  await page.getByRole('button', { name: 'Make a link' }).click();
  await expect(page.getByRole('status')).toContainText('The link is on.');
  const link = await page.getByLabel('Link to this report').inputValue();
  const visitor = await browser.newContext();
  const shared = await visitor.newPage();
  const opened = await shared.goto(link);
  expect(opened?.headers()['cache-control']).toBe('no-store');
  await expect(shared.getByRole('heading', { level: 1 })).toHaveText(/^Acme Pools, [A-Z][a-z]+ 20\d\d$/);
  await expect(shared.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  await expect(shared.getByRole('link', { name: 'Pool builder wanted', exact: true })).toHaveAttribute('href', post);
  await expect(shared.getByRole('link', { name: 'See the bid on Pool builder wanted' })).toHaveAttribute('href', 'https://example.com/bid');
  await page.getByRole('button', { name: 'Turn the link off' }).click();
  await expect(page.getByRole('status')).toContainText('The link is off');
  await shared.reload();
  await expect(shared.getByText('This link shows no report. It may have been turned off.')).toBeVisible();
  await visitor.close();
});
