import { expect, test } from './fixtures.js';

test('home page loads, hydrates and fits the viewport', async ({ page }) => {
  const response = await page.goto('/', { waitUntil: 'networkidle' });
  expect(response?.status()).toBe(200);
  expect(response?.headers()['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  const assets = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => (entry as PerformanceResourceTiming).name));
  expect(assets.some(url => /\/_app\/immutable\/entry\/start\.[\w-]+\.js$/.test(url))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a missing page returns 404 and its link returns home', async ({ page }) => {
  const response = await page.goto('/not-a-page', { waitUntil: 'networkidle' });
  expect(response?.status()).toBe(404);
  await page.getByRole('link', { name: 'Return home' }).click();
  await expect(page).toHaveURL('/');
});

test('health endpoint answers ok without caching', async ({ request }) => {
  const response = await request.get('/healthz');
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect((await response.text()).trim()).toBe('ok');
});

test('build marker reports the deployed commit', async ({ request }) => {
  const expected = process.env.EXPECTED_COMMIT;
  if (!expected) throw new Error('Set EXPECTED_COMMIT to the commit the image was built from');
  const response = await request.get('/build.json');
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ commit: expected });
});

test('robots.txt blocks indexing until public pages are ready', async ({ request }) => {
  const response = await request.get('/robots.txt');
  expect(response.status()).toBe(200);
  expect(await response.text()).toMatch(/Disallow: \//);
});
