import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { httpError } from '../http-error.js';
import type { SessionStage } from './sessions.js';
import { formError } from '../forms.js';
import { isAdmin, type User } from './users.js';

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

/** The session and user the auth hook found at this stage; the guard has already refused requests without them. */
function sessionAt(event: Pick<RequestEvent, 'locals'>, stage: SessionStage) {
  const { session, user } = event.locals;
  if (!session || !user) throw new Error('A guarded route ran without a session; the auth hook did not run');
  if (session.stage !== stage) throw new Error(`A ${stage} route ran for a ${session.stage} session; the auth hook did not guard it`);
  return { session, user };
}

/** The signed-in session and user. */
export function signedIn(event: Pick<RequestEvent, 'locals'>) {
  return sessionAt(event, 'signed_in');
}

/** The signed-in admin. Anyone else gets the router's own 404, so the admin pages never show that they exist. */
export function signedInAdmin(event: Pick<RequestEvent, 'locals'>, adminEmails: readonly string[]) {
  const current = signedIn(event);
  if (isAdmin(current.user.email, adminEmails)) return current;
  event.locals.log.warn({ userId: current.user.id }, 'Admin page refused to a user who is not an admin');
  httpError(event.locals, 404, 'Not Found');
}

/** The session waiting for its second factor, and its user. */
export function waitingForSecondFactor(event: Pick<RequestEvent, 'locals'>) {
  return sessionAt(event, 'second_factor');
}

/** How long after signing in a session may change how the account signs in, so a stolen session cookie cannot swap the second factors. */
export const RECENT_SIGN_IN_MS = 15 * 60 * 1000;
export const RECENT_SIGN_IN_MESSAGE = 'Changes to two-factor sign-in need a sign-in from the last 15 minutes. Sign out, sign in again, then make the change.';

/** Whether a session signed in recently enough to change how the account signs in. Signed-in sessions are made new at each full sign-in. */
export function signedInRecently(session: { createdAt: Date }, now: Date): boolean {
  return now.getTime() - session.createdAt.getTime() <= RECENT_SIGN_IN_MS;
}

/** The session and user when they signed in recently enough to change how the account signs in; otherwise logs the refusal and returns undefined. */
export function recentlySignedIn(event: Pick<RequestEvent, 'locals'>, now: Date) {
  const current = signedIn(event);
  if (signedInRecently(current.session, now)) return current;
  event.locals.log.warn({ userId: current.user.id, signedInAt: current.session.createdAt }, 'Two-factor change refused: the sign-in is older than 15 minutes');
  return undefined;
}

/** Wraps an action that changes how the account signs in, or the account itself, so it runs only for a recent sign-in. */
export function needsRecentSignIn<E extends Pick<RequestEvent, 'locals'>, T>(action: (event: E, user: User) => Promise<T>) {
  return async (event: E) => {
    const current = recentlySignedIn(event, new Date());
    if (!current) return formError(403, RECENT_SIGN_IN_MESSAGE);
    return action(event, current.user);
  };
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
