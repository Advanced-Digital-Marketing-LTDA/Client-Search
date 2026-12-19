import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.APP_URL ?? 'http://127.0.0.1:4330';
const commit = process.argv[2];
assert.match(commit ?? '', /^[a-f0-9]{40}$/, 'Pass the expected full source commit');

const home = await fetch(base);
assert.equal(home.status, 200);
assert.match(home.headers.get('content-type'), /text\/html/);
assert.match(home.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
const html = await home.text();
assert.match(html, /ClientSearch/);
assert.equal([...html.matchAll(/<title>/g)].length, 1);
const script = /"\.\/(_app\/immutable\/entry\/start\.[a-zA-Z0-9_-]+\.js)"/.exec(html)?.[1];
assert.ok(script, 'Missing client hydration script');
const asset = await fetch(`${base}/${script}`);
assert.equal(asset.status, 200);
assert.match(asset.headers.get('content-type'), /javascript/);
const health = await fetch(`${base}/healthz`);
assert.equal(health.status, 200);
assert.match(health.headers.get('content-type'), /text\/plain/);
assert.equal((await health.text()).trim(), 'ok');
assert.equal(health.headers.get('cache-control'), 'no-store');
const marker = await fetch(`${base}/build.json`);
assert.equal(marker.status, 200);
assert.match(marker.headers.get('content-type'), /application\/json/);
assert.equal((await marker.json()).commit, commit);
const robots = await fetch(`${base}/robots.txt`);
assert.equal(robots.status, 200);
assert.match(await robots.text(), /Disallow: \//);
const missing = await fetch(`${base}/not-a-page`);
assert.equal(missing.status, 404);
assert.match(await missing.text(), /Page not found/);

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
async function checkViewport(viewport) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  assert.equal((await page.goto(base, { waitUntil: 'networkidle' })).status(), 200);
  assert.equal(await page.title(), 'ClientSearch');
  assert.equal(await page.locator('title').count(), 1);
  assert.equal(await page.locator('h1').textContent(), 'ClientSearch');
  assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.equal((await page.goto(`${base}/not-a-page`, { waitUntil: 'networkidle' })).status(), 404);
  assert.equal(await page.locator('h1').textContent(), 'Page not found');
  assert.equal(await page.title(), 'Page not found');
  await page.getByRole('link', { name: 'Return home' }).click();
  await page.getByRole('heading', { name: 'ClientSearch', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}
try {
  await Promise.all([{ width: 1440, height: 900 }, { width: 390, height: 844 }].map(checkViewport));
} finally {
  await browser.close();
}
console.log('Production image: HTTP, client asset, marker, hydration, health, 404/home and desktop/mobile checks passed.');
