import { randomUUID } from 'node:crypto';
import { email, signInByLink } from './accounts.js';
import { sendAlerts, giveFinds } from './finds.js';
import { expect, test } from './fixtures.js';
import { linkPath, waitForMail } from './mail.js';

test('a new find arrives by email, and the email’s links pause its search’s emails and turn off all of them without signing in', async ({ page, browser }) => {
  const user = email('alerts');
  const title = `Need a pool ${randomUUID()}`;
  await signInByLink(page, user, 'new account');
  await giveFinds(user, [title], { emailed: true });
  await sendAlerts(user);
  const mail = await waitForMail(user, `New find: ${title}`);
  const findPage = mail.text.match(/In ClientSearch: (\S+)/)![1]!;
  await page.goto(new URL(findPage).pathname);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);

  const signedOut = await browser.newContext();
  const reader = await signedOut.newPage();
  const pauseLink = new URL(linkPath(mail, '/email-alerts'), page.url()).href;
  await reader.goto(pauseLink);
  await reader.getByRole('button', { name: 'Pause emails from “Pools”' }).click();
  await expect(reader.getByRole('status')).toHaveText('Emails from “Pools” are paused.');
  await page.goto('/app/searches');
  await expect(page.getByRole('region', { name: 'Pools' })).toContainText('Emails paused.');
  await page.getByRole('button', { name: 'Resume emails of Pools' }).click();
  await expect(page.getByRole('button', { name: 'Pause emails of Pools' })).toBeVisible();

  await reader.goto(mail.unsubscribe!);
  await reader.getByRole('button', { name: 'Turn off all email alerts' }).click();
  await expect(reader.getByRole('status')).toHaveText('“Pools” sends you no emails. All your email alerts are off.');
  await page.getByRole('link', { name: 'Edit Pools' }).click();
  await expect(page.getByLabel('Email me new finds')).toHaveValue('');

  // An old email still unsubscribes from the other searches once its own emails nothing.
  await giveFinds(user, [], { emailed: true });
  await reader.goto(mail.unsubscribe!);
  await expect(reader.getByRole('status')).toHaveText('“Pools” sends you no emails.');
  await reader.getByRole('button', { name: 'Turn off all email alerts' }).click();
  await expect(reader.getByRole('status')).toHaveText('“Pools” sends you no emails. All your email alerts are off.');
  await signedOut.close();
});

test.describe('with a link that names no search', () => {
  test('the page says so and offers nothing to press', async ({ page }) => {
    await page.goto(`/email-alerts?token=${randomUUID()}&do=stop`);
    await expect(page.getByRole('alert')).toHaveText('This link does not work. Open the newest email, or sign in and change your emails under Searches, Clients or New listings.');
    await expect(page.getByRole('button')).toHaveCount(0);
  });
});
