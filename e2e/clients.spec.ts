import { randomUUID } from 'node:crypto';
import { email, signInByLink } from './accounts.js';
import { giveFinds, makeTasksDue, sendAlerts } from './finds.js';
import { expect, test } from './fixtures.js';
import { linkPath, waitForMail } from './mail.js';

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
