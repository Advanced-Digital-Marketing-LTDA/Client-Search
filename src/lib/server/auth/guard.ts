import type { Cookies } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { recordAccess } from '../access-log.js';
import type { Database } from '../db/client.js';
import { hasAcceptedCurrentTerms } from '../legal.js';
import { readSession, SESSION_COOKIE, type IssuedSession } from './sessions.js';
import { hasSecondFactor, isAdmin } from './users.js';

/** Pages and endpoints that need a signed-in user. */
const SIGNED_IN = [/^\/app(?:\/|$)/, /^\/settings(?:\/|$)/, /^\/admin(?:\/|$)/, /^\/accept-terms(?:\/|$)/, /^\/api\/passkeys\/registration(?:\/|$)/];
/** Pages and endpoints for a session that has passed the first factor and waits for the second. */
const SECOND_FACTOR = [/^\/signin\/two-factor(?:\/|$)/, /^\/api\/passkeys\/authentication(?:\/|$)/];
/** The page where a user accepts the current terms; it is all a signed-in user who has not may reach, beyond the public pages. */
const ACCEPT_TERMS = '/accept-terms';
const ACCEPT_PATH = /^\/accept-terms$/;
/** Where a user who has not accepted the current terms may still go: the terms page, and the privacy settings, so they can download their data or delete their account instead. */
const TERMS_OPTIONAL = [ACCEPT_PATH, /^\/settings\/privacy(?:\/export)?$/];
/** Where an admin without two-factor sign-in may still go: the page that sets it up, the passkey endpoints it calls, and the terms they accept first. */
const SECURITY_SETTINGS = '/settings/security';
const SETUP_PATHS = [/^\/settings\/security$/, /^\/api\/passkeys\/registration(?:\/options)?$/, ACCEPT_PATH];
/** Endpoints called with fetch, which answer with JSON errors instead of redirects. */
const JSON_API = /^\/api\//;
/** Any origin works here: safeNext only checks that a value stays on it. */
const PROBE_ORIGIN = 'https://next.invalid';
const SIGN_IN_AGAIN = 'Your sign-in expired. Sign in again.';

export function setSessionCookie(cookies: Cookies, url: URL, issued: IssuedSession): void {
  cookies.set(SESSION_COOKIE, issued.token, { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:', expires: issued.session.expiresAt });
}

export function clearSessionCookie(cookies: Cookies, url: URL): void {
  cookies.delete(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:' });
}

/**
 * A same-site path to return to after signing in; anything else, such as //evil.example, /.//evil.example or a full URL, becomes /app.
 * The value is read the way a browser reads it, which drops tabs and newlines and treats \\ as /, and returned in that form.
 */
export function safeNext(value: string | null): string {
  if (value === null || !value.startsWith('/')) return '/app';
  const url = URL.parse(value, PROBE_ORIGIN);
  if (url?.origin !== PROBE_ORIGIN) return '/app';
  // Dot segments such as /.//evil.example normalize to a path that a browser reads as another site.
  if (url.pathname.startsWith('//')) return '/app';
  return url.pathname + url.search + url.hash;
}

function seeOther(location: string): Response {
  return new Response(null, { status: 303, headers: { location } });
}

/** A redirect for a page, or a JSON error with the same meaning for an endpoint called with fetch. */
function refuse(path: string, location: string, status: number, message: string): Response {
  if (!JSON_API.test(path)) return seeOther(location);
  return Response.json({ message }, { status });
}

/**
 * The path as the router matches it: SvelteKit decodes escapes such as %73 before matching routes, so /%73ettings
 * reaches /settings and must be guarded as /settings. Undefined when it cannot be decoded, which the router refuses.
 */
// Stryker disable BlockStatement: an emptied catch block also returns undefined, so that mutant is equivalent.
export function routedPath(pathname: string): string | undefined {
  try {
    // The same decoding as SvelteKit's router (decode_pathname in @sveltejs/kit, not exported): %25 stays escaped.
    return pathname.split('%25').map(decodeURI).join('%25');
  } catch (err) {
    // Stryker disable next-line ConditionalExpression: decodeURI throws only URIError, so passing others on is unreachable.
    if (!(err instanceof URIError)) throw err;
    return undefined;
  }
}
// Stryker restore BlockStatement

/** A page to send the visitor to that returns them to where they were going. */
function withNext(page: string, url: URL): string {
  const params = new URLSearchParams({ next: url.pathname + url.search });
  return `${page}?${params}`;
}

/**
 * Reads the session cookie into locals, records the access for the access log, and guards the protected pages: signed-out visitors go to sign-in, a session
 * waiting for its second factor goes to that step, a user who has not accepted the current terms goes to accept them, and an admin without two-factor
 * sign-in goes to set it up.
 */
export function createAuthHandle(database: () => Database, adminEmails: () => readonly string[]): Handle {
  return async ({ event, resolve }) => {
    const { cookies, locals, url } = event;
    const token = cookies.get(SESSION_COOKIE);
    if (token !== undefined) {
      const valid = await readSession(database(), locals.log, token, new Date());
      if (valid) {
        locals.session = valid.session;
        locals.user = valid.user;
        if (valid.renewed) setSessionCookie(cookies, url, { token, session: valid.session });
        await recordAccess(database(), event, valid.user.id);
      } else clearSessionCookie(cookies, url);
    }
    const path = routedPath(url.pathname);
    if (path === undefined) {
      locals.log.debug({ path: url.pathname }, 'Path cannot be decoded; the router refuses it');
      return resolve(event);
    }
    const { session, user } = locals;
    if (SIGNED_IN.some(pattern => pattern.test(path))) {
      // Stryker disable next-line LogicalOperator: the hook above sets session and user together, so && and || agree.
      if (!session || !user) return refuse(path, withNext('/signin', url), 401, SIGN_IN_AGAIN);
      if (session.stage === 'second_factor') return refuse(path, '/signin/two-factor', 403, 'Finish signing in first.');
      if (!TERMS_OPTIONAL.some(pattern => pattern.test(path)) && !hasAcceptedCurrentTerms(user)) {
        locals.log.info({ userId: user.id, accepted: user.legalVersion }, 'User sent to accept the current terms');
        return refuse(path, withNext(ACCEPT_TERMS, url), 403, 'Accept the current terms first.');
      }
      if (!SETUP_PATHS.some(pattern => pattern.test(path)) && isAdmin(user.email, adminEmails()) && !(await hasSecondFactor(database(), user.id))) {
        locals.log.info({ userId: user.id }, 'Admin sent to set up two-factor sign-in');
        return refuse(path, `${SECURITY_SETTINGS}?required=1`, 403, 'Turn on two-factor sign-in first.');
      }
    }
    if (SECOND_FACTOR.some(pattern => pattern.test(path)) && session?.stage !== 'second_factor') {
      return session ? refuse(path, '/app', 409, 'You are already signed in.') : refuse(path, '/signin', 401, SIGN_IN_AGAIN);
    }
    return resolve(event);
  };
}
