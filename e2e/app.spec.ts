import { expect, test } from './fixtures.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('home page loads and fits the viewport', async ({ page }) => {
  const response = await page.goto('/', { waitUntil: 'networkidle' });
  expect(response?.status()).toBe(200);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('every response carries its own v4 request id', async ({ request }) => {
  const first = (await request.get('/')).headers()['x-request-id'];
  const second = (await request.get('/')).headers()['x-request-id'];
  expect(first).toMatch(UUID_V4);
  expect(second).toMatch(UUID_V4);
  expect(second).not.toBe(first);
});

test('pages carry the security headers and a nonce-based content security policy', async ({ request }) => {
  const headers = (await request.get('/signin')).headers();
  expect(headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin' });
  const policy = Object.fromEntries(headers['content-security-policy']!.split(';').map(part => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  expect(policy['script-src']).toEqual(["'self'", expect.stringMatching(/^'nonce-[A-Za-z0-9+/=]+'$/)]);
  expect(policy).toMatchObject({ 'default-src': ["'self'"], 'frame-ancestors': ["'none'"], 'form-action': ["'self'", 'https://checkout.stripe.com', 'https://billing.stripe.com'], 'object-src': ["'none'"], 'base-uri': ["'none'"] });
  const again = (await request.get('/signin')).headers()['content-security-policy'];
  expect(again).not.toBe(headers['content-security-policy']);
});

test('a form post from another site is refused', async ({ request }) => {
  const response = await request.post('/signin?/password', { form: { email: 'a@e2e.clientsearch.example', password: 'not the password at all' }, headers: { origin: 'https://cross-site.example' } });
  expect(response.status()).toBe(403);
  expect(await response.text()).toBe('Cross-site POST form submissions are forbidden');
});

test.describe('missing page', () => {
  test.use({ allowedStatuses: [404] });

  test('returns 404, shows the request id it was logged under, and its link goes home without reloading the page', async ({ page }) => {
    const response = await page.goto('/not-a-page', { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(404);
    await expect(page.getByText('Reference:').locator('code')).toHaveText(response?.headers()['x-request-id'] ?? 'missing x-request-id');
    const documentLoads: string[] = [];
    page.on('request', request => {
      if (request.resourceType() === 'document') documentLoads.push(request.url());
    });
    await page.getByRole('link', { name: 'Return home' }).click();
    await expect(page).toHaveURL('/');
    expect(documentLoads).toEqual([]);
  });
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

test('robots.txt blocks every crawler from the whole site until public pages are ready, but for what Google checks the Android app against and shared reports, whose noindex it has to read', async ({ request }) => {
  const response = await request.get('/robots.txt');
  expect(response.status()).toBe(200);
  const rules = (await response.text())
    .split('\n')
    .map(line => line.replace(/#.*/, '').trim())
    .filter(Boolean)
    .map(line => line.split(':').map(part => part.trim()));
  expect(rules).toEqual([
    ['User-agent', '*'],
    ['Allow', '/.well-known/assetlinks.json'],
    ['Allow', '/reports'],
    ['Disallow', '/']
  ]);
});

test('the site icon loads', async ({ page }) => {
  await page.goto('/');
  const href = await page.locator('link[rel="icon"]').getAttribute('href');
  if (!href) throw new Error('The page has no site icon link');
  const response = await page.request.get(new URL(href, page.url()).href);
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('image/svg+xml');
});

test('the footer leads to the privacy policy and terms, and each page links to its other language', async ({ page }) => {
  await page.goto('/');
  for (const [footer, path, other, otherPath] of [
    ['Privacy', '/privacy', 'Em português', '/pt/privacidade'],
    ['Terms', '/terms', 'Em português', '/pt/termos'],
    ['Privacidade', '/pt/privacidade', 'In English', '/privacy'],
    ['Termos', '/pt/termos', 'In English', '/terms']
  ] as const) {
    await page.getByRole('navigation', { name: 'Legal' }).getByRole('link', { name: footer, exact: true }).click();
    await expect(page).toHaveURL(path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('link', { name: other }).click();
    await expect(page).toHaveURL(otherPath);
  }
});

test.describe('uncaught browser errors', () => {
  test.use({ causedError: 'caused by the test' });

  test('a thrown error and a rejected promise each reach the server once, in full', async ({ page }) => {
    const reports: { message: string; status: number }[] = [];
    page.on('response', response => {
      if (response.url().endsWith('/api/client-errors')) reports.push({ message: response.request().postDataJSON().message, status: response.status() });
    });
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      setTimeout(() => { throw new Error('thrown, caused by the test 日本語'); });
      setTimeout(() => void Promise.reject(new Error('rejected, caused by the test')));
    });
    await expect.poll(() => reports.length).toBe(2);
    await page.waitForLoadState('networkidle');
    expect(reports.sort((a, b) => a.message.localeCompare(b.message))).toEqual([
      { message: 'rejected, caused by the test', status: 204 },
      { message: 'thrown, caused by the test 日本語', status: 204 }
    ]);
  });
});
