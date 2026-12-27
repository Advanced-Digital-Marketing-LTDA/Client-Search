import { email, signInByLink } from './accounts.js';
import { newOnMap, runMapNext, sendAlerts } from './finds.js';
import { expect, test } from './fixtures.js';
import { saveKey } from './keys.js';
import { linkPath, waitForMail } from './mail.js';

// The worker finishes the job it is on first, which may be another test's search of a public feed.
test.setTimeout(150_000);

test('watch a map search, see and be emailed what is new on the map the day after, and stop the emails and the watch', async ({ page }) => {
  const user = email('listings');
  await signInByLink(page, user, 'new account');
  await page.goto('/settings/keys');
  await saveKey(page, 'Google Maps');
  await page.goto('/app/map/new');
  await expect(page.getByText('You have no map search to watch yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Make one' }).click();
  await page.getByLabel('Kind of business').fill('plumbers');
  await page.getByLabel('Place', { exact: true }).fill('Austin, TX');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Searching for plumbers in Austin, TX. Businesses show up as they are found.');
  await runMapNext(user);

  await page.goto('/app/map');
  await page.getByRole('link', { name: 'New listings', exact: true }).click();
  await page.getByLabel('Most businesses a day').selectOption('10');
  const emailMe = page.getByRole('checkbox', { name: 'Email me new listings: plumbers in Austin, TX' });
  const notifyMe = page.getByRole('checkbox', { name: 'Notify me of new listings: plumbers in Austin, TX' });
  await expect(notifyMe).toBeChecked();
  await emailMe.check();
  await page.getByRole('button', { name: 'Watch: plumbers in Austin, TX' }).click();
  await expect(page.getByRole('status')).toHaveText('Watching plumbers in Austin, TX.');
  await expect(page.getByText('Looking now.')).toBeVisible();
  await expect(page.getByText('No phone, computer or Telegram chat takes your notifications yet.')).toBeVisible();
  await runMapNext(user);
  // The first look only notes which businesses are there, and the page shows that it is over without a reload.
  await expect(page.getByText(/Last look on .+: 0 new listings\./)).toBeVisible({ timeout: 60_000 });
  const leads = page.getByRole('main').locator('ol').getByRole('listitem');
  await expect(leads).toHaveCount(0);

  await newOnMap(user, 'e2e-soon');
  await expect(async () => {
    await runMapNext(user);
    await page.reload();
    await expect(leads.getByRole('heading')).toHaveText(['Soon Plumbing'], { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect(page.getByText(/Last look on .+: 1 new listing\./)).toBeVisible();
  await expect(leads).toContainText('Not open yet');

  await sendAlerts(user);
  const mail = await waitForMail(user, 'New listing: Soon Plumbing');
  expect(mail.text).toContain('Your map search “plumbers in Austin, TX” has a new listing on Google Maps.');
  await page.goto(linkPath(mail, '/email-alerts'));
  await page.getByRole('button', { name: 'Stop emails from “plumbers in Austin, TX”' }).click();
  await expect(page.getByRole('status')).toHaveText('“plumbers in Austin, TX” sends you no emails. All your email alerts are off.');
  await page.getByRole('link', { name: 'what each watched map search does' }).click();
  await expect(emailMe).not.toBeChecked();
  await expect(notifyMe).toBeChecked();

  await page.getByLabel('Website').selectOption('Bad website');
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(page.getByText('Nothing here matches.')).toBeVisible();
  await page.getByRole('link', { name: 'Show every new listing in this list' }).click();
  await page.getByRole('button', { name: 'Mark contacted: Soon Plumbing' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as contacted.');

  await page.getByRole('button', { name: 'Stop watching: plumbers in Austin, TX' }).click();
  await expect(page.getByRole('status')).toHaveText('No longer watched. What it found stays on your list.');
  await expect(page.getByRole('button', { name: 'Watch: plumbers in Austin, TX' })).toBeVisible();
});
