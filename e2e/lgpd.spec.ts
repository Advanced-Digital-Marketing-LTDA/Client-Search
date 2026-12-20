import { randomUUID } from 'node:crypto';
import { email, signInByLink } from './accounts.js';
import { expect, test } from './fixtures.js';

test.describe('the removal page', () => {
  test.use({ allowedStatuses: [400] });

  test('takes a handle for review without an account, says so once it is requested, and explains a bad entry', async ({ page }) => {
    const handle = `@e2e_${randomUUID().slice(0, 8)}`;
    await page.goto('/removal');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Remove a post or handle from ClientSearch');
    await page.getByLabel('Link to the post, or your handle').fill('two words');
    await page.getByRole('button', { name: 'Remove from ClientSearch' }).click();
    await expect(page.getByText('Enter a link such as https://www.reddit.com/r/… or a handle such as @yourname.')).toBeVisible();
    await page.getByLabel('Link to the post, or your handle').fill(handle);
    await page.getByRole('button', { name: 'Remove from ClientSearch' }).click();
    await expect(page.getByRole('status')).toHaveText('Done. Posts by this handle will be kept out of ClientSearch once your request is reviewed.');
    await page.goto('/removal');
    await page.getByLabel('Link to the post, or your handle').fill(handle.toUpperCase());
    await page.getByRole('button', { name: 'Remove from ClientSearch' }).click();
    await expect(page.getByRole('status')).toHaveText('This was already requested, so nothing more is needed.');
  });

  test('works in Portuguese, reached from the English page', async ({ page }) => {
    await page.goto('/removal');
    await page.getByRole('link', { name: 'Em português' }).click();
    await expect(page).toHaveURL(/\/pt\/remocao$/);
    await page.getByLabel('Link da publicação ou seu perfil').fill(`https://www.reddit.com/r/pools/comments/${randomUUID()}/?utm_source=share`);
    await page.getByRole('button', { name: 'Remover do ClientSearch' }).click();
    await expect(page.getByRole('status')).toHaveText('Pronto. Esta publicação já está oculta no ClientSearch e será apagada quando o seu pedido for revisado.');
    await page.goto('/pt/remocao');
    await page.getByRole('link', { name: 'In English' }).click();
    await expect(page).toHaveURL(/\/removal$/);
  });
});

test.describe('the admin pages', () => {
  test.use({ allowedStatuses: [404] });

  test('is a missing page to a signed-in user who is not an admin', async ({ page }) => {
    await signInByLink(page, email('member'));
    for (const [path, heading] of [['/admin/incidents', 'Security incidents'], ['/admin/removals', 'Removal requests']] as const) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(404);
      await expect(page.getByRole('heading', { name: heading })).toHaveCount(0);
    }
  });
});
