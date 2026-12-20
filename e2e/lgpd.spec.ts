import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';

test.describe('the incident register', () => {
  test.use({ allowedStatuses: [404] });

  test('is a missing page to a signed-in user who is not an admin', async ({ page }) => {
    await signInByLink(page, email('member'), 'new account');
    const response = await page.goto('/admin/incidents');
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Security incidents' })).toHaveCount(0);
  });
});
