import { afterAll, beforeAll, expect, it } from 'vitest';
import { createUser } from '#lib/server/auth/users.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './new/+page.server.js';

let app: WebApp;
let engines: SearchStandIn;
beforeAll(async () => {
  engines = await startSearchStandIn();
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' }, { search: engines.endpoints, previewTimeoutMs: 200 });
});
afterAll(async () => {
  await app.close();
  await engines.close();
});

it('says what to do when a preview takes too long, and leaves the free one', async () => {
  engines.respond('/perplexity/search', () => ({ body: { results: [] }, delayMs: 5_000 }));
  const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const token = await tokenFor(app.connection, user);
  const form = { name: 'Pools', language: 'en', sells: 'service', offer: 'Custom pools', audience: 'Homeowners', painPoints: 'no builder calls back', charges: 'job', minBudgets: '', phrases: 'need a pool', exclusions: '', sites: 'reddit', providers: 'perplexity', lookBack: '3d', frequency: '1d', minScore: '70', examples: '[]' };
  const event = await webEvent(app.connection, '/app/searches/new', { method: 'POST', token, form });
  expect(await outcomeOf(() => actions.preview!(event as never))).toMatchObject({ failure: { status: 503, data: { errors: { preview: 'The preview took too long. Try fewer phrases, platforms or search engines.' }, values: { phrases: 'need a pool' } } } });
  const reload = await webEvent(app.connection, '/app/searches/new', { token });
  expect(await load(reload as never)).toMatchObject({ builder: { canPreview: true } });
});
