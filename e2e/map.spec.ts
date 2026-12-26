import { email, signInByLink } from './accounts.js';
import { runMapNext } from './finds.js';
import { expect, test } from './fixtures.js';
import { saveKey } from './keys.js';

test.use({ allowedStatuses: [400, 409] });

// The worker finishes the job it is on first, which may be another test's search of a public feed.
test.setTimeout(90_000);

test('search the map for businesses, then contact and hide those without a website', async ({ page }) => {
  const user = email('map');
  await signInByLink(page, user, 'new account');
  await page.goto('/app');
  await page.getByRole('link', { name: 'Map search', exact: true }).click();
  await page.getByRole('link', { name: 'Make your first map search' }).click();
  await expect(page.getByText('No map searches yet.')).toBeVisible();
  const search = async (kind: string) => {
    await page.getByLabel('Kind of business').fill(kind);
    await page.getByLabel('Place', { exact: true }).fill('Austin, TX');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
  };
  await search('plumbers');
  await expect(page.getByRole('alert')).toHaveText('Save your Google Maps key in Provider keys first.');
  await page.goto('/settings/keys');
  await saveKey(page, 'Google Maps');
  await page.goto('/app/map/searches');
  // Spaces alone reach the server, which says what is missing beside the field and keeps the rest.
  await search('  ');
  await expect(page.getByRole('alert')).toHaveText('Type a kind of business, such as plumbers.');
  await expect(page.getByLabel('Place', { exact: true })).toHaveValue('Austin, TX');
  await search('plumbers');
  await expect(page.getByRole('status')).toHaveText('Searching for plumbers in Austin, TX. Businesses show up as they are found.');

  await runMapNext(user);
  // The worker runs it, and the page shows that without a reload.
  const card = page.getByRole('region', { name: 'plumbers in Austin, TX' });
  await expect(card).toContainText('Last run: 3 new businesses in Austin, TX, USA.', { timeout: 60_000 });
  await expect(page.getByRole('status')).toHaveCount(0);
  await card.getByRole('link', { name: 'See businesses: plumbers in Austin, TX' }).click();
  const leads = page.getByRole('main').getByRole('listitem');
  await expect(leads.getByRole('heading')).toHaveText(['Ann’s Plumbing', 'Joe’s Plumbing']);
  await expect(leads.first().getByRole('link', { name: 'https://www.facebook.com/anns-plumbing' })).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  await expect(leads.first()).toContainText('Plumber · 30 reviews');
  await expect(leads.last()).toContainText('4.5 stars from 12 reviews');
  await expect(leads.last().getByRole('link', { name: '+1 512-555-0100' })).toHaveAttribute('href', 'tel:+15125550100');
  await expect(leads.last().getByRole('link', { name: 'Open in Google Maps: Joe’s Plumbing' })).toHaveAttribute('href', /query_place_id=e2e-joes$/);

  await page.getByLabel('Website').selectOption('No website at all');
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(leads.getByRole('heading')).toHaveText(['Joe’s Plumbing']);
  await page.getByRole('button', { name: 'Mark contacted: Joe’s Plumbing' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as contacted.');
  await expect(page.getByRole('status')).toBeFocused();
  await expect(page.getByText('Nothing here matches.')).toBeVisible();
  const lists = page.getByRole('navigation', { name: 'Lists of businesses' });
  await lists.getByRole('link', { name: 'Contacted' }).click();
  await expect(leads.getByRole('heading')).toHaveText(['Joe’s Plumbing']);
  await page.getByRole('button', { name: 'Move back to New: Joe’s Plumbing' }).click();
  await expect(page.getByRole('status')).toHaveText('Back on the New list.');

  // Deleting the search takes two presses, and its businesses stay.
  await page.getByRole('link', { name: 'Map searches', exact: true }).click();
  await card.getByRole('button', { name: 'Delete: plumbers in Austin, TX', exact: true }).click();
  await card.getByRole('button', { name: 'Yes, delete: plumbers in Austin, TX' }).click();
  await expect(page.getByText('No map searches yet.')).toBeVisible();
  await page.goto('/app/map');
  await expect(leads.getByRole('heading')).toHaveText(['Ann’s Plumbing', 'Joe’s Plumbing']);
});
