import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';
import { linkPath, waitForMail } from './mail.js';

test('download my data, rename the workspace, move to a new email, then delete the account', async ({ page }) => {
  const address = email('privacy');
  await signInByLink(page, address, 'new account');
  await page.getByRole('link', { name: 'Privacy settings' }).click();
  await expect(page).toHaveURL(/\/settings\/privacy$/);

  // A browser download skips the suite's X-Forwarded-For header, which the app requires behind its proxy, so the
  // link's target is fetched with the page's own cookies instead.
  const href = await page.getByRole('link', { name: 'Download my data' }).getAttribute('href');
  const response = await page.request.get(href ?? 'missing href');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-disposition']).toMatch(/^attachment; filename="clientsearch-data-\d{4}-\d{2}-\d{2}\.json"$/);
  const exported = await response.json();
  expect(exported).toMatchObject({ account: { email: address }, workspaces: [{ name: 'My workspace', role: 'owner' }] });

  await page.getByLabel('Name', { exact: true }).fill('Pool Pros');
  await page.getByRole('button', { name: 'Rename workspace' }).click();
  await expect(page.getByRole('status')).toHaveText('Renamed to Pool Pros.');

  const next = email('moved');
  await page.getByLabel('New email').fill(next);
  await page.getByRole('button', { name: 'Send link to new email' }).click();
  await expect(page.getByRole('status')).toHaveText(`We sent an email to ${next}. If the address is free to use, it holds a link that works once and expires in 1 hour.`);
  await page.goto(linkPath(await waitForMail(next, 'Confirm your new email for ClientSearch'), '/confirm-email'));
  await page.getByRole('button', { name: 'Use this email' }).click();
  await expect(page).toHaveURL(/\/signin\?notice=email_changed$/);
  await waitForMail(address, 'Your ClientSearch email was changed');

  await signInByLink(page, next, 'returning');
  await expect(page.getByRole('heading', { name: 'Pool Pros' })).toBeVisible();
  await page.goto('/settings/privacy');
  await page.getByLabel(`Type ${next} to confirm`).fill(next);
  await page.getByRole('button', { name: `Delete ${next} and its data` }).click();
  await expect(page).toHaveURL(/\/signin\?notice=deleted$/);
  await expect(page.getByRole('status')).toHaveText('Your account and its data were deleted.');
  await page.goto('/app');
  await expect(page).toHaveURL(/\/signin\?next=%2Fapp$/);
});
