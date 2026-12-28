import { email, signInByLink } from './accounts.js';
import { runMapNext } from './finds.js';
import { expect, test } from './fixtures.js';
import { JOB_SEARCHES } from './global-setup.js';
import { saveKey } from './keys.js';

test.use({ allowedStatuses: [400] });

// The worker finishes the job it is on first, which may be another test's search of a public feed.
test.setTimeout(90_000);

test('find a job opening for freelancers with searches Claude suggests, and mark it contacted', async ({ page }) => {
  const user = email('openings');
  await signInByLink(page, user, 'new account');
  await page.goto('/settings/keys');
  await saveKey(page, 'PrismCrawl');
  await saveKey(page, 'Anthropic (Claude)');
  await page.goto('/app');
  await page.getByRole('link', { name: 'Job openings', exact: true }).click();
  await page.getByRole('link', { name: 'Make your first job search' }).click();
  await expect(page.getByText('No job searches yet.')).toBeVisible();

  const [service, types, country, searches] = [page.getByLabel('Service you offer'), page.getByLabel('Types of business'), page.getByLabel('Country'), page.getByLabel('Searches of Google Jobs')];
  await service.fill('web design');
  await types.fill('dental clinic\nbrewery');
  await country.selectOption('United States');
  await searches.fill('freelance logo jobs');
  const example = page.getByRole('button', { name: 'Add remote freelance seo jobs' });
  await example.click();
  await expect(searches).toHaveValue('freelance logo jobs\nremote freelance seo jobs');
  await expect(example).toBeDisabled();
  await page.getByRole('button', { name: 'Suggest searches' }).click();
  await expect(searches).toHaveValue(JOB_SEARCHES.join('\n'));
  await expect(types).toHaveValue('dental clinic\nbrewery');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Searching for web design in United States. Openings show up when the search ends.');

  await runMapNext(user);
  const card = page.getByRole('region', { name: 'web design in United States' });
  await expect(card).toContainText('At: dental clinic, brewery');
  await expect(card).toContainText('Last run: 1 new opening.', { timeout: 60_000 });
  await card.getByRole('link', { name: 'See openings: web design in United States' }).click();

  const leads = page.getByRole('main').getByRole('listitem');
  await expect(leads.getByRole('heading')).toHaveText(['Freelance web designer']);
  await expect(leads).toContainText('Bright Dental · dental clinic · Austin, TX');
  await expect(leads).toContainText('Open to: freelancers, agencies · Pay: $60 an hour');
  await expect(leads.getByRole('link', { name: 'Open the ad on LinkedIn: Freelance web designer, Bright Dental' })).toHaveAttribute('href', 'https://www.linkedin.com/jobs/view/1');
  await page.getByLabel('Open to').selectOption('Contractors');
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await page.getByRole('link', { name: 'Show every opening in this list' }).click();
  await page.getByRole('button', { name: 'Mark contacted: Freelance web designer, Bright Dental' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as contacted.');
  await page.getByRole('navigation', { name: 'Lists of job openings' }).getByRole('link', { name: 'Contacted' }).click();
  await expect(leads.getByRole('heading')).toHaveText(['Freelance web designer']);
});
