import type { Logger } from 'pino';
import type { ProviderRequest } from './adapter.js';

export interface CallOptions {
  /** The provider's name, as errors and logs give it. */
  name: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** What the logs call the request; a search unless given. */
  kind?: string;
  /** Whether answers hold secrets, so that not even one that cannot be read is logged. */
  secretAnswers?: boolean;
}

/** A provider answered a call with a status that is not OK. The message names only the status. */
export class CallRefused extends Error {
  constructor(
    name: string,
    readonly status: number
  ) {
    super(`${name} answered ${status}`);
  }
}

const endpointOf = (url: URL) => `${url.origin}${url.pathname}`;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const signalOf = ({ signal, timeoutMs }: CallOptions) => AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

/** Logs an answer whose status is not OK, with its body as `shown` gives it, also when that body stops arriving. */
export async function logRefusal(logger: Logger, response: Response, fields: Record<string, unknown>, message: string, shown = (body: string) => body): Promise<void> {
  const refused = { ...fields, status: response.status };
  try {
    logger.warn({ ...refused, body: shown(await response.text()) }, message);
  } catch (err) {
    logger.warn({ ...refused, body: null, err }, message);
  }
}

/**
 * Sends one request to a provider, or another service that answers in JSON, and returns its JSON body. A redirect is not followed, so the key in the request's
 * headers never goes to another host. Throws, after logging, on a network failure, a status that is not OK, a body
 * that stops arriving or one that is not JSON. The status is checked first, and a refusal's body is read only for the
 * log, so the error names only the status and a provider's own words never reach a page.
 */
export async function callProvider(logger: Logger, request: ProviderRequest, options: CallOptions): Promise<unknown> {
  const { name, kind = 'Search', secretAnswers = false } = options;
  const endpoint = endpointOf(request.url);
  logger.debug({ provider: name, endpoint }, `${kind} call sent`);
  let response: Response;
  try {
    response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, redirect: 'manual', signal: signalOf(options) });
  } catch (err) {
    logger.warn({ provider: name, endpoint, err }, `${kind} call failed`);
    throw new Error(`${name} could not be reached`, { cause: err });
  }
  if (!response.ok) {
    await logRefusal(logger, response, { provider: name, endpoint, location: response.headers.get('location') }, `${kind} call refused`);
    throw new CallRefused(name, response.status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    logger.warn({ provider: name, endpoint, status: response.status, err }, `${kind} answer could not be read`);
    throw new Error(`${name}’s answer could not be read`, { cause: err });
  }
  try {
    const body: unknown = JSON.parse(text);
    logger.debug({ provider: name, endpoint, status: response.status }, `${kind} call answered`);
    return body;
  } catch (err) {
    logger.warn({ provider: name, endpoint, ...(secretAnswers ? { length: text.length } : { body: text }) }, `${kind} call answered with a body that is not JSON`);
    // The parser's error quotes the text.
    throw new Error(`${name} answered with a body that is not JSON`, secretAnswers ? {} : { cause: err });
  }
}

/**
 * Where a redirect link points, read from its Location header without following it, so the page itself is never
 * fetched. Only links on `origin` are read. Null, logged, when the link is elsewhere or its answer is not a redirect to a
 * web page, which leaves that one find out. Throws, after logging, when the redirect cannot be reached or answers with
 * a throttle or server error, since then every link would be lost.
 */
export async function resolveRedirect(logger: Logger, link: string, origin: string, options: CallOptions): Promise<string | null> {
  const { name } = options;
  const url = new URL(link);
  if (url.origin !== origin) {
    logger.warn({ provider: name, origin: url.origin }, 'Search result link is not on the provider’s redirect');
    return null;
  }
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'manual', signal: signalOf(options) });
  } catch (err) {
    logger.warn({ provider: name, err }, 'Search result redirect could not be read');
    throw new Error(`${name}’s redirect could not be reached`, { cause: err });
  }
  await response.body?.cancel();
  if (response.status === 429 || response.status >= 500) {
    logger.warn({ provider: name, status: response.status }, 'Search result redirect refused');
    throw new Error(`${name}’s redirect answered ${response.status}`);
  }
  const location = response.headers.get('location');
  // A missing header reads as "null", which is not a link.
  const target = URL.parse(String(location));
  if (!REDIRECTS.has(response.status) || target === null || !['http:', 'https:'].includes(target.protocol)) {
    logger.warn({ provider: name, status: response.status, location }, 'Search result redirect does not point to a web page');
    return null;
  }
  logger.debug({ provider: name }, 'Search result redirect read');
  return target.toString();
}
