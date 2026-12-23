import Stripe from 'stripe';
import type { Logger } from 'pino';
import { z } from 'zod';

/** Where Stripe takes requests. */
export const STRIPE_API = 'https://api.stripe.com';
/** How long one request to Stripe may take; it is sent at most twice more, with the same idempotency key. */
const STRIPE_TIMEOUT_MS = 10_000;
const STRIPE_RETRIES = 2;

/** Stripe did not do what it was asked, or answered what does not fit. What Stripe said is in the logs only. */
export class StripeFailed extends Error {
  constructor(
    message: string,
    /** Stripe's name for the problem, such as resource_missing. */
    readonly code: string | undefined
  ) {
    super(message);
    this.name = 'StripeFailed';
  }
}

/** Makes one request to Stripe and returns the parts of its answer `answer` names. Throws a StripeFailed, after logging why. */
export type AskStripe = <Answer extends z.ZodType>(logger: Logger, what: string, answer: Answer, ask: (stripe: Stripe) => Promise<unknown>) => Promise<z.infer<Answer>>;

/** The error to throw, after logging it, when a request to Stripe failed. */
function refusal(logger: Logger, what: string, err: unknown): unknown {
  if (!(err instanceof Stripe.errors.StripeError)) {
    logger.error({ err, what }, 'Stripe could not be asked');
    return err;
  }
  // Its message can quote what was sent, such as an email address. The request id finds it all in Stripe's own log.
  const { type, code, param, statusCode, requestId } = err;
  logger.error({ what, type, code, param, status: statusCode, stripeRequestId: requestId }, 'Stripe did not do what it was asked');
  return new StripeFailed(`Stripe failed to ${what}`, code);
}

/** Stripe as the hosted service's own account reaches it, at `endpoint`: Stripe itself, or a stand-in for it in tests. */
export function stripeAt(endpoint: string, secretKey: string): AskStripe {
  const { protocol, hostname, port } = new URL(endpoint);
  const stripe = new Stripe(secretKey, {
    protocol: protocol === 'http:' ? 'http' : 'https',
    host: hostname,
    port: port === '' ? undefined : port,
    httpClient: Stripe.createFetchHttpClient(),
    timeout: STRIPE_TIMEOUT_MS,
    maxNetworkRetries: STRIPE_RETRIES,
    telemetry: false
  });
  return async (logger, what, answer, ask) => {
    logger.debug({ what }, 'Stripe request sent');
    let answered: unknown;
    try {
      answered = await ask(stripe);
    } catch (err) {
      throw refusal(logger, what, err);
    }
    const fits = answer.safeParse(answered);
    if (!fits.success) {
      logger.error({ what, unread: fits.error.issues.map(({ path, code }) => `${path.join('.')}: ${code}`) }, 'Stripe’s answer does not fit');
      throw new StripeFailed(`Stripe’s answer when asked to ${what} does not fit`, undefined);
    }
    logger.debug({ what }, 'Stripe answered');
    return fits.data;
  };
}
