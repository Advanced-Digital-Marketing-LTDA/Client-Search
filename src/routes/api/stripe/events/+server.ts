import { appServices } from '#lib/server/app.js';
import { receiveEvent } from '#lib/server/billing/events.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import type { RequestHandler } from './$types';

/** Takes what Stripe tells the hosted service, such as that a checkout was paid. The worker acts on it, so Stripe has its answer at once. */
export const POST: RequestHandler = async ({ request, locals }) => {
  const { billing, keys } = appServices();
  if (billing === null) {
    if (keys.mode === 'hosted') locals.log.error({ mode: keys.mode }, 'Stripe event refused: the Stripe settings are missing or wrong');
    else locals.log.warn({ mode: keys.mode }, 'Stripe event refused: this server sells nothing');
    httpError(locals, 404, 'Not found');
  }
  if (!(await receiveEvent(webDatabase().db, locals.log, billing.webhookSecret, await request.text(), request.headers.get('stripe-signature'), new Date()))) httpError(locals, 400, 'This is not an event Stripe signed');
  return new Response(null, { status: 204 });
};
