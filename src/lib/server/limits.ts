import type { RequestEvent } from '@sveltejs/kit';
import { requestContext } from './app.js';
import { recordEvent } from './auth/audit.js';
import type { Database } from './db/client.js';
import { webDatabase } from './db/web.js';
import { formError } from './forms.js';
import { httpError } from './http-error.js';
import { hitLimit, type Limit } from './rate-limit.js';

const MINUTE = 60_000;

/** How often one caller may use each part of sign-in, and how often one browser may report errors. */
export const LIMITS = {
  /** Password, link, confirmation and reset attempts from one address. */
  signIn: { name: 'sign_in', max: 30, windowMs: 15 * MINUTE },
  /** Second-factor attempts from one address, on top of the per-session cap. */
  secondFactor: { name: 'second_factor', max: 30, windowMs: 15 * MINUTE },
  /** Second-factor attempts for one account from any address, so a leaked password can't buy unlimited fresh guesses. */
  secondFactorPerAccount: { name: 'second_factor_account', max: 20, windowMs: 15 * MINUTE },
  /** Sign-in, reset and sign-up emails sent to one address. */
  emailsTo: { name: 'email', max: 5, windowMs: 15 * MINUTE },
  /** Sign-in, reset and sign-up emails asked for from one caller's address. */
  emailsFrom: { name: 'email_ip', max: 20, windowMs: 15 * MINUTE },
  /** Drafts of a search one user asks Claude for. */
  drafts: { name: 'drafts', max: 20, windowMs: 60 * MINUTE },
  /** Previews of a search one user asks for. */
  previews: { name: 'previews', max: 10, windowMs: 60 * MINUTE },
  /** Reply ideas one user asks for. */
  replies: { name: 'replies', max: 30, windowMs: 60 * MINUTE },
  /** Searches for ordinary posts one user asks for. */
  ordinaryPosts: { name: 'ordinary_posts', max: 20, windowMs: 60 * MINUTE },
  /** Runs of map searches one user begins. */
  mapSearches: { name: 'map_searches', max: 30, windowMs: 60 * MINUTE },
  /** Clicks from one address on what the links in emails of finds do. */
  emailAlerts: { name: 'email_alerts', max: 30, windowMs: 15 * MINUTE },
  /** Links that connect a Telegram chat, and looks for the chat, that one user asks for. */
  telegram: { name: 'telegram', max: 30, windowMs: 15 * MINUTE },
  /** Visits to Stripe's pages, and returns from its checkout, that one user makes. */
  billing: { name: 'billing', max: 30, windowMs: 15 * MINUTE },
  clientErrors: { name: 'client_errors', max: 60, windowMs: MINUTE }
} as const satisfies Record<string, Limit>;

/** A limit and who it counts: an address, an email or a user id. */
export type LimitCheck = readonly [limit: Limit, subject: string];

type LimitedEvent = Pick<RequestEvent, 'getClientAddress' | 'request' | 'locals' | 'setHeaders'>;

/** The check for a password, link, confirmation or reset attempt: per caller's address. */
export function signInLimits(event: Pick<RequestEvent, 'getClientAddress'>): LimitCheck[] {
  return [[LIMITS.signIn, event.getClientAddress()]];
}

/** The checks for a second-factor prompt or answer: per caller's address, then per account. */
export function secondFactorLimits(event: Pick<RequestEvent, 'getClientAddress'>, userId: string): LimitCheck[] {
  return [
    [LIMITS.secondFactor, event.getClientAddress()],
    [LIMITS.secondFactorPerAccount, userId]
  ];
}

/** The checks for a request that sends an email: per caller's address, then per recipient. */
export function emailLimits(event: Pick<RequestEvent, 'getClientAddress'>, email: string): LimitCheck[] {
  return [
    [LIMITS.emailsFrom, event.getClientAddress()],
    [LIMITS.emailsTo, email]
  ];
}

/**
 * Counts the request against each check in order and stops at the first that refuses it, returning the seconds to
 * wait, or undefined when every check allows it. A refusal sets Retry-After, and the first one in its window goes to
 * the audit log, so a flood leaves one entry rather than thousands.
 */
export async function refusal(event: LimitedEvent, checks: readonly LimitCheck[], db: Database = webDatabase().db, now = new Date()): Promise<number | undefined> {
  for (const [limit, subject] of checks) {
    const result = await hitLimit(db, event.locals.log, limit, subject, now);
    if (result.allowed) continue;
    if (result.firstRefusal) await recordEvent(db, event.locals.log, requestContext(event), { event: 'rate_limited', succeeded: false, at: now, details: { limit: limit.name } });
    event.setHeaders({ 'retry-after': String(result.retryAfterSeconds) });
    return result.retryAfterSeconds;
  }
  return undefined;
}

export function waitMessage(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

/** For a form action: a 429 failure to return when a check refuses, keeping the values typed. */
export async function limitForm(event: LimitedEvent, checks: readonly LimitCheck[], values: Record<string, string> = {}) {
  const wait = await refusal(event, checks);
  return wait === undefined ? undefined : formError(429, waitMessage(wait), values);
}

/** For an endpoint: throws a 429 when a check refuses. */
export async function limitRequest(event: LimitedEvent, checks: readonly LimitCheck[]): Promise<void> {
  const wait = await refusal(event, checks);
  if (wait !== undefined) httpError(event.locals, 429, waitMessage(wait));
}
