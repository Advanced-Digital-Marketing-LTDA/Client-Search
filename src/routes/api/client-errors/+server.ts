import { CLIENT_ERROR_MAX_BYTES } from '#lib/client-error-limits.js';
import { clientErrorSchema } from '#lib/client-error.js';
import { reportFor } from '#lib/errors.js';
import { isJson } from '#lib/json-content.js';
import { httpError } from '#lib/server/http-error.js';
import { LIMITS, limitRequest } from '#lib/server/limits.js';
import type { RequestHandler } from './$types';

/** Receives errors caught in the browser so they land in the server logs with the rest, at the level the server would use. */
export const POST: RequestHandler = async event => {
  const { request, locals } = event;
  await limitRequest(event, [[LIMITS.clientErrors, event.getClientAddress()]]);
  if (!isJson(request.headers)) httpError(locals, 415, 'Send the report as application/json');
  const body = await request.text();
  if (Buffer.byteLength(body) > CLIENT_ERROR_MAX_BYTES) httpError(locals, 413, 'Report too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (cause) {
    locals.log.warn({ err: cause }, 'Client error report is not JSON');
    httpError(locals, 400, 'Report is not valid JSON');
  }
  const result = clientErrorSchema.safeParse(parsed);
  if (!result.success) {
    locals.log.warn({ issues: result.error.issues.map(issue => ({ path: issue.path, message: issue.message })) }, 'Client error report rejected');
    httpError(locals, 400, 'Report does not match the expected shape');
  }
  locals.log[reportFor(result.data.kind, result.data.status).level]({ client: result.data }, 'Browser error');
  return new Response(null, { status: 204 });
};
