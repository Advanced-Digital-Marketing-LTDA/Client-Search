import type { Logger } from 'pino';
import type { RequestEvent } from '@sveltejs/kit';
import { CLAUDE_ENDPOINT } from './ai/claude.js';
import { androidAppOf, type AndroidApp } from './android.js';
import { PUSH_SERVICES } from './alerts/devices.js';
import { pushKeys } from './alerts/push.js';
import { TELEGRAM_API } from './alerts/telegram-bot.js';
import { STRIPE_API, stripeAt, type AskStripe } from './billing/stripe.js';
import type { RequestContext } from './auth/audit.js';
import type { AuthDeps } from './auth/flows.js';
import { relyingPartyFor, type RelyingParty } from './auth/passkeys.js';
import type { Database } from './db/client.js';
import { webDatabase } from './db/web.js';
import type { WebEnv } from './env.js';
import { COMPANY, type CompanyDetails } from './company.js';
import { legalDetailsOf } from './legal.js';
import { createMailer, type Mailer } from './mail/mailer.js';
import { keySettingsOf, type KeySettings } from './providers/keys.js';
import { logProblems, type GroupReport } from './settings.js';
import { SEARCH_ENDPOINTS, type SearchEndpoints } from './search/adapter.js';

/** The outside services the pages call. Production uses `OUTSIDE`; tests point these at local stand-ins. */
export interface Outside {
  /** Where Claude is called. */
  claude: string;
  /** Where the search providers are called. */
  search: SearchEndpoints;
  /** Where browsers may have their notifications sent. */
  pushServices: readonly string[];
  /** Where the bots that send Telegram alerts are called. */
  telegram: string;
  /** Where Stripe is called. */
  stripe: string;
  /** How long a preview may wait for Claude and the search providers, in milliseconds. */
  previewTimeoutMs: number;
}
const OUTSIDE: Outside = { claude: CLAUDE_ENDPOINT, search: SEARCH_ENDPOINTS, pushServices: PUSH_SERVICES, telegram: TELEGRAM_API, stripe: STRIPE_API, previewTimeoutMs: 90_000 };

/** What request handlers need beyond the database: settings, the mailer, the passkey site and the outside services. */
export interface AppServices extends Outside {
  origin: string;
  adminEmails: readonly string[];
  /** The accounts that pay nothing on the hosted service. */
  freeEmails: readonly string[];
  totpKey: Buffer;
  mailer: Mailer;
  rp: RelyingParty;
  /** Who runs this copy of ClientSearch and who processes data for them, as the legal pages name them. */
  legal: CompanyDetails;
  keys: KeySettings;
  /** What selling plans and credits needs; null while Stripe is not set up and on a self-hosted server, which sells nothing. */
  billing: { ask: AskStripe; webhookSecret: string } | null;
  /** The key browsers know the app by when they turn on notifications. */
  pushKey: string;
  /** The Android app that opens this server's web app; null when none is set up. */
  android: AndroidApp | null;
  /** How the settings the web server can start without are. */
  optional: readonly GroupReport[];
}

let current: AppServices | undefined;

/** Builds the services from the validated environment, the company details and where the outside services are, once, at startup. */
export function configureApp(env: WebEnv, logger: Logger, company: CompanyDetails = COMPANY, outside = OUTSIDE): AppServices {
  if (current) throw new Error('The app is already configured');
  const legal = legalDetailsOf(company);
  logProblems(logger, env.optional);
  const keys = keySettingsOf(env, logger);
  const { STRIPE_SECRET_KEY: stripeKey, STRIPE_WEBHOOK_SECRET: webhookSecret } = env;
  const billing = stripeKey === undefined || webhookSecret === undefined ? null : { ask: stripeAt(outside.stripe, stripeKey), webhookSecret };
  current = { origin: env.ORIGIN, adminEmails: env.ADMIN_EMAILS, freeEmails: env.FREE_ACCOUNT_EMAILS, totpKey: env.TOTP_ENCRYPTION_KEY, mailer: createMailer(env.SMTP_URL, env.EMAIL_FROM, logger), rp: relyingPartyFor(env.ORIGIN), legal, keys, billing, pushKey: pushKeys(env.PUSH_PRIVATE_KEY).publicKey, android: androidAppOf(env), optional: env.optional, ...outside };
  logger.debug({ origin: env.ORIGIN, company: legal.name, admins: env.ADMIN_EMAILS.length, freeAccounts: env.FREE_ACCOUNT_EMAILS.length, mode: keys.mode, appKeys: Object.keys(keys.appKeys), billing: billing !== null, android: current.android?.packageName }, 'App services configured');
  return current;
}

export function appServices(): AppServices {
  if (!current) throw new Error('App services were used before the server configured them');
  return current;
}

/** The caller's address and browser, for the audit log. */
export function requestContext(event: Pick<RequestEvent, 'getClientAddress' | 'request'>): RequestContext {
  return { ip: event.getClientAddress(), userAgent: event.request.headers.get('user-agent') };
}

/** Sign-in dependencies for one request. */
export function authDepsFor(event: Pick<RequestEvent, 'getClientAddress' | 'request' | 'locals'>, db: Database = webDatabase().db): AuthDeps {
  const services = appServices();
  return { db, logger: event.locals.log, mailer: services.mailer, origin: services.origin, context: requestContext(event), now: new Date() };
}
