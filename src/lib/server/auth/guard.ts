import type { Cookies } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import type { Database } from '../db/client.js';
import { readSession, SESSION_COOKIE, type IssuedSession } from './sessions.js';
import { hasSecondFactor, isAdmin } from './users.js';

/** Pages and endpoints that need a signed-in user. */
const SIGNED_IN = [/^\/app(?:\/|$)/, /^\/settings(?:\/|$)/, /^\/api\/passkeys\/registration(?:\/|$)/];
/** Pages and endpoints for a session that has passed the first factor and waits for the second. */
const SECOND_FACTOR = [/^\/signin\/two-factor(?:\/|$)/, /^\/api\/passkeys\/authentication(?:\/|$)/];
/** Where an admin without two-factor sign-in may still go: the page that sets it up. */
const SECURITY_SETTINGS = '/settings/security';

export function setSessionCookie(cookies: Cookies, url: URL, issued: IssuedSession): void {
  cookies.set(SESSION_COOKIE, issued.token, { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:', expires: issued.session.expiresAt });
}

export function clearSessionCookie(cookies: Cookies, url: URL): void {
  cookies.delete(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:' });
}

/** A same-site path to return to after signing in; anything else, such as //evil.example or a full URL, becomes /app. */
export function safeNext(value: string | null): string {
  if (value === null || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/app';
  return value;
}

function seeOther(location: string): Response {
  return new Response(null, { status: 303, headers: { location } });
}

function signInPath(url: URL): string {
  const params = new URLSearchParams({ next: url.pathname + url.search });
  return `/signin?${params}`;
}

/**
 * Reads the session cookie into locals and guards the protected pages: signed-out visitors go to sign-in, a session
 * waiting for its second factor goes to that step, and an admin without two-factor sign-in goes to set it up.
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
      } else clearSessionCookie(cookies, url);
    }
    const path = url.pathname;
    const { session, user } = locals;
    if (SIGNED_IN.some(pattern => pattern.test(path))) {
      if (!session || !user) return seeOther(signInPath(url));
      if (session.stage === 'second_factor') return seeOther('/signin/two-factor');
      if (path !== SECURITY_SETTINGS && isAdmin(user.email, adminEmails()) && !(await hasSecondFactor(database(), user.id))) {
        locals.log.info({ userId: user.id }, 'Admin sent to set up two-factor sign-in');
        return seeOther(`${SECURITY_SETTINGS}?required=1`);
      }
    }
    if (SECOND_FACTOR.some(pattern => pattern.test(path)) && session?.stage !== 'second_factor') return seeOther(session ? '/app' : '/signin');
    return resolve(event);
  };
}
