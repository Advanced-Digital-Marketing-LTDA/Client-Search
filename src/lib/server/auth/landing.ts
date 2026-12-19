import type { Cookies } from '@sveltejs/kit';
import { setSessionCookie } from './guard.js';
import type { IssuedSession } from './sessions.js';

/** Sets the session cookie and returns where to go: the second-factor step if the session waits for one, else `next`. */
export function landAfterFirstFactor(cookies: Cookies, url: URL, issued: IssuedSession, next: string): string {
  setSessionCookie(cookies, url, issued);
  if (issued.session.stage === 'signed_in') return next;
  return `/signin/two-factor?${new URLSearchParams({ next })}`;
}
