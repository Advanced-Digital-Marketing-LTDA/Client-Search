import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { jobs } from '#lib/server/db/schema.js';
import { signedEvent } from '#lib/server/testing/stripe.js';
import { outcomeOf, startWebApp, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { POST } from './+server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

async function send({ body, signature }: { body: string; signature: string | null }) {
  const event = await webEvent(app.connection, '/api/stripe/events', { method: 'POST', body });
  if (signature !== null) event.request.headers.set('stripe-signature', signature);
  return outcomeOf(() => POST(event as never));
}
const queued = async (id: string) => (await app.connection.db.select().from(jobs).where(eq(jobs.dedupeKey, `stripe-event:${id}`))).length;

it('takes an event Stripe signed, twice too, and queues it once', async () => {
  const sent = signedEvent('invoice.paid', 'in_1', new Date());
  for (let time = 0; time < 2; time += 1) expect(await send(sent)).toEqual({ data: expect.objectContaining({ status: 204 }) });
  expect(await queued(sent.id)).toBe(1);
});

it('refuses one Stripe did not sign, and queues nothing', async () => {
  const sent = signedEvent('invoice.paid', 'in_1', new Date());
  const forged = signedEvent('invoice.paid', 'in_1', new Date(), { id: sent.id, secret: 'whsec_other' });
  for (const each of [{ ...sent, signature: null }, forged, { ...sent, body: '{}' }]) expect(await send(each)).toEqual({ error: { status: 400, message: 'This is not an event Stripe signed' } });
  expect(await queued(sent.id)).toBe(0);
});
