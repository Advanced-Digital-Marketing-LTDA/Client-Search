import { afterAll, beforeAll, expect, it } from 'vitest';
import { newOwner } from '#lib/server/testing/alerts.js';
import { signedEvent } from '#lib/server/testing/stripe.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { POST } from '../../api/stripe/events/+server.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ DEPLOYMENT_MODE: 'self-hosted', PERPLEXITY_API_KEY: undefined });
});
afterAll(() => app.close());

it('sells nothing on a self-hosted server and takes no events there', async () => {
  const token = await tokenFor(app.connection, { id: (await newOwner(app.connection.db)).userId });
  expect(await outcomeOf(async () => load((await webEvent(app.connection, '/settings/billing', { token })) as never))).toEqual({ data: { billing: null } });
  for (const [action, form] of [['buy', { product: 'credits_1500' }], ['manage', {}]] as const) {
    const event = await webEvent(app.connection, `/settings/billing?/${action}`, { method: 'POST', token, form });
    expect(await outcomeOf(() => actions[action]!(event as never))).toEqual({ failure: { status: 404, data: { errors: { form: 'This server sells no plans or credits.' }, values: {} } } });
  }
  const { body, signature } = signedEvent('invoice.paid', 'in_1', new Date());
  const event = await webEvent(app.connection, '/api/stripe/events', { method: 'POST', body });
  event.request.headers.set('stripe-signature', signature);
  expect(await outcomeOf(() => POST(event as never))).toEqual({ error: { status: 404, message: 'Not found' } });
});
