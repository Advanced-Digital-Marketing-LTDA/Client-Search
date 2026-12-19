import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { httpError } from '../http-error.js';

/** Reads a JSON body against a schema; malformed JSON or a body that doesn't fit is a 400 naming the problem. */
export async function readJson<T extends z.ZodType>(event: Pick<RequestEvent, 'request' | 'locals'>, schema: T): Promise<z.infer<T>> {
  let body: unknown;
  try {
    body = await event.request.json();
  } catch (err) {
    // Only a parse failure is the caller's fault; a body that failed to arrive is passed on.
    if (!(err instanceof SyntaxError)) throw err;
    event.locals.log.warn({ err }, 'Request body is not JSON');
    httpError(event.locals, 400, 'The request body must be JSON.');
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    event.locals.log.warn({ issues: result.error.issues.map(issue => ({ path: issue.path, message: issue.message })) }, 'Request body has the wrong shape');
    httpError(event.locals, 400, 'The request body has the wrong shape.');
  }
  return result.data;
}

/** The token an emailed link carries, or an empty one, for the page to post back. */
export function linkToken(url: URL): { token: string } {
  return { token: url.searchParams.get('token') ?? '' };
}

/** The session and user the auth hook found; the guard has already refused requests without them. */
export function signedIn(event: Pick<RequestEvent, 'locals'>) {
  const { session, user } = event.locals;
  if (!session || !user) throw new Error('A guarded route ran without a session; the auth hook did not run');
  return { session, user };
}

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** The shape of a browser's WebAuthn answer; @simplewebauthn/server checks the contents. */
export const registrationResponse = z.looseObject({
  id: base64url,
  rawId: base64url,
  type: z.literal('public-key'),
  response: z.looseObject({ clientDataJSON: base64url, attestationObject: base64url, transports: z.array(z.string()).optional() }),
  clientExtensionResults: z.looseObject({})
});

export const authenticationResponse = z.looseObject({
  id: base64url,
  rawId: base64url,
  type: z.literal('public-key'),
  response: z.looseObject({ clientDataJSON: base64url, authenticatorData: base64url, signature: base64url, userHandle: base64url.optional() }),
  clientExtensionResults: z.looseObject({})
});
