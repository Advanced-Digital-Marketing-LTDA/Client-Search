import { email, signInByLink } from './accounts.js';
import { runMapNext } from './finds.js';
import { expect, test } from './fixtures.js';
import { COMPANY_WORDS } from './global-setup.js';
import { saveKey } from './keys.js';

test.use({ allowedStatuses: [400, 409] });

// The worker finishes the job it is on first, which may be another test's search of a public feed.
test.setTimeout(90_000);

test('find companies on Instagram with words Claude suggests, and mark one contacted', async ({ page }) => {
  const user = email('instagram');
  await signInByLink(page, user, 'new account');
  await page.goto('/settings/keys');
  await saveKey(page, 'PrismCrawl');
  await page.goto('/app');
  await page.getByRole('link', { name: 'On Instagram', exact: true }).click();
  await page.getByRole('link', { name: 'Make your first Instagram search' }).click();
  await expect(page.getByText('No Instagram searches yet.')).toBeVisible();

  const [kind, place, country, words] = [page.getByLabel('Kind of company'), page.getByLabel('Place', { exact: true }), page.getByLabel('Country'), page.getByLabel('Other words for it')];
  await kind.fill('print shop');
  await place.fill('Austin, TX');
  await country.selectOption('United States');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Save your Anthropic (Claude) key in Provider keys first.');
  await expect(kind).toHaveValue('print shop');
  await page.goto('/settings/keys');
  await saveKey(page, 'Anthropic (Claude)');
  await page.goto('/app/instagram/searches');

  // Suggesting fills in the words and keeps what was typed, also the second time.
  await kind.fill('print shop');
  await place.fill('Austin, TX');
  await country.selectOption('United States');
  for (let turn = 0; turn < 2; turn += 1) {
    await words.fill('');
    await page.getByRole('button', { name: 'Suggest words' }).click();
    await expect(words).toHaveValue(COMPANY_WORDS.join('\n'));
    await expect(kind).toHaveValue('print shop');
    await expect(country).toHaveValue('us');
  }
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Searching for print shop in Austin, TX. Companies show up when the search ends.');
  await expect(kind).toHaveValue('');
  await expect(country).toHaveValue('us');

  await runMapNext(user);
  // The worker runs it, and the page shows that without a reload and leaves what is typed alone.
  await kind.fill('bakery');
  const card = page.getByRole('region', { name: 'print shop in Austin, TX' });
  await expect(card).toContainText(`Also: ${COMPANY_WORDS.join(', ')}`);
  await expect(card).toContainText('Last run: 1 new business.', { timeout: 60_000 });
  await expect(kind).toHaveValue('bakery');
  await card.getByRole('link', { name: 'See businesses: print shop in Austin, TX' }).click();

  const leads = page.getByRole('main').getByRole('listitem');
  await expect(leads.getByRole('heading')).toHaveText(['Kong Prints']);
  await expect(leads).toContainText('@kong.prints · Austin · print shop in Austin, TX');
  await expect(leads.getByRole('link', { name: '+1 512-555-0147' })).toHaveAttribute('href', 'tel:+15125550147');
  await expect(leads.getByRole('link', { name: 'Open on Instagram: Kong Prints' })).toHaveAttribute('href', 'https://www.instagram.com/kong.prints/');
  await page.getByLabel('Contact details').selectOption('Has an email address');
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(page.getByText('Nothing here matches.')).toBeVisible();
  await page.getByRole('link', { name: 'Show every company in this list' }).click();
  await page.getByRole('button', { name: 'Mark contacted: Kong Prints' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as contacted.');
  await page.getByRole('navigation', { name: 'Lists of businesses' }).getByRole('link', { name: 'Contacted' }).click();
  await expect(leads.getByRole('heading')).toHaveText(['Kong Prints']);
});
