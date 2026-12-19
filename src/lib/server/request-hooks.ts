import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { levelForStatus, reportFor, statusOf } from '#lib/errors.js';

/**
 * Headers sent on every response. The content security policy is set by SvelteKit, which adds each page's nonces and
 * hashes. The referrer policy is same-origin rather than no-referrer because with no-referrer browsers send
 * `Origin: null` on form posts, which SvelteKit's cross-site check refuses; links out still send no referrer.
 */
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self)'
};

/** Gives each request an id, logs it on arrival and completion at a level set by its status, returns the id as x-request-id and adds the security headers. */
export function createHandle(logger: Logger, newId: () => string = randomUUID): Handle {
  return async ({ event, resolve }) => {
    const requestId = newId();
    const started = performance.now();
    event.locals.requestId = requestId;
    event.locals.log = logger.child({ requestId, method: event.request.method, path: event.url.pathname });
    event.locals.log.debug({ route: event.route.id }, 'Request received');
    const resolved = await resolve(event);
    // Responses passed through from fetch() or Response.redirect() have immutable headers.
    const response = new Response(resolved.body, { status: resolved.status, statusText: resolved.statusText, headers: new Headers(resolved.headers) });
    response.headers.set('x-request-id', requestId);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value);
    // Browsers ignore HSTS over plain http, and sending it there would pin a local or test host to https.
    if (event.url.protocol === 'https:') response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    event.locals.log[levelForStatus(response.status)]({ status: response.status, ms: Math.round(performance.now() - started) }, 'Request completed');
    return response;
  };
}

/** Logs every caught error with its kind, status, route, stack and causes; hides only unknown errors' messages from the visitor. */
export function createHandleError(logger: Logger, newId: () => string = randomUUID): HandleServerError {
  return input => {
    const { kind, error, event } = input;
    let { requestId, log: requestLog } = event.locals;
    if (requestLog === undefined) {
      requestId = newId();
      requestLog = logger.child({ requestId, method: event.request.method, path: event.url.pathname });
      requestLog.error({ route: event.route.id }, 'Error raised before the request hook set a request id');
    }
    const status = statusOf(kind, error);
    const report = reportFor(kind, status);
    const fields: Record<string, unknown> = { err: error, kind, status, route: event.route.id };
    if (input.kind === 'validation') {
      fields.issues = input.issues.map(issue => ({ path: issue.path, message: issue.message }));
      fields.remote = input.remote;
    }
    requestLog[report.level](fields, 'Request error');
    return report.publicMessage === undefined ? { requestId } : { message: report.publicMessage, requestId };
  };
}
