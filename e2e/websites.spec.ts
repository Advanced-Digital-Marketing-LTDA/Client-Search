import { email, signInByLink } from './accounts.js';
import { runMapNext } from './finds.js';
import { expect, test } from './fixtures.js';
import { DESIGN, newHomepages } from './global-setup.js';
import { saveKey } from './keys.js';

test.use({ allowedStatuses: [400, 409] });

// The worker finishes the job it is on first, which may be another test's search of a public feed.
test.setTimeout(120_000);

test('check typed websites, see the worst with its pictures, and mark it contacted', async ({ page }) => {
  const user = email('websites');
  const homepages = newHomepages();
  await signInByLink(page, user, 'new account');
  await page.goto('/app/map');
  await page.getByRole('link', { name: 'Bad website', exact: true }).click();
  await expect(page.getByText('No website checked yet.')).toBeVisible();
  const addresses = page.getByLabel('Web addresses, one on each line');
  const both = `http://${homepages.opens}\nhttp://${homepages.broken}`;
  await addresses.fill(both);
  await page.getByRole('button', { name: 'Add and check' }).click();
  await expect(page.getByRole('alert')).toHaveText('Save your Anthropic (Claude) key in Provider keys first.');
  await page.goto('/settings/keys');
  await saveKey(page, 'Anthropic (Claude)');
  await page.goto('/app/map/websites');
  // What is wrong shows beside the field, which keeps what was typed.
  await addresses.fill('not a website');
  await page.getByRole('button', { name: 'Add and check' }).click();
  await expect(page.getByRole('alert')).toHaveText('“not a website” is not a web address.');
  await expect(addresses).toHaveValue('not a website');
  await addresses.fill(both);
  await page.getByRole('button', { name: 'Add and check' }).click();
  await expect(page.getByRole('status')).toHaveText(/^Checking\. \d of 2 websites done\.$/);
  // The form with the pressed button is gone, so a keyboard goes on from here.
  await expect(page.getByRole('status')).toBeFocused();

  await runMapNext(user);
  // The worker has the browser open them, and the page shows the result without a reload.
  const leads = page.getByRole('main').locator('ol').getByRole('listitem').filter({ has: page.getByRole('heading') });
  await expect(page.getByText('Last check: 2 of 2 websites.')).toBeVisible({ timeout: 90_000 });
  await expect(leads.getByRole('heading')).toHaveText([homepages.opens]);
  await expect(leads).toContainText(`Bad design score: ${DESIGN.score} of 100`);
  await expect(leads).toContainText(DESIGN.reasons.join(''));
  // Both pictures arrived, each as wide as what it shows.
  for (const [name, width] of [['on a computer', 1280], ['on a phone', 390]] as const) {
    const picture = leads.getByRole('img', { name: `Homepage of ${homepages.opens}, ${name}` });
    await picture.scrollIntoViewIfNeeded();
    await expect.poll(() => picture.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(width);
  }

  await page.getByRole('combobox', { name: 'Websites', exact: true }).selectOption('Could not be checked');
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(leads.getByRole('heading')).toHaveText([homepages.broken]);
  await expect(leads).toContainText('Did not open. ClientSearch tries once more after a day.');
  await page.getByRole('link', { name: 'Bad website', exact: true }).click();
  await page.getByRole('button', { name: `Mark contacted: ${homepages.opens}` }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as contacted.');
  await page.getByRole('navigation', { name: 'Lists of businesses' }).getByRole('link', { name: 'Contacted' }).click();
  await expect(leads.getByRole('heading')).toHaveText([homepages.opens]);
});
