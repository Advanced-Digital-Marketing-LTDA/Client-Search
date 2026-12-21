import type { Logger } from 'pino';
import type { RequestEvent } from '@sveltejs/kit';
import type { RequestContext } from './auth/audit.js';
import type { AuthDeps } from './auth/flows.js';
import { relyingPartyFor, type RelyingParty } from './auth/passkeys.js';
import type { Database } from './db/client.js';
import { webDatabase } from './db/web.js';
import type { WebEnv } from './env.js';
import { COMPANY, type CompanyDetails } from './company.js';
import { legalDetailsOf, type LegalDetails } from './legal.js';
import { createMailer, type Mailer } from './mail/mailer.js';
import type { KeySettings } from './providers/keys.js';
import { appKeysOf, PROVIDER_IDS } from './providers/registry.js';

/** What request handlers need beyond the database: settings, the mailer and the passkey site. */
export interface AppServices {
  origin: string;
  adminEmails: readonly string[];
  totpKey: Buffer;
  mailer: Mailer;
  rp: RelyingParty;
  legal: LegalDetails;
  keys: KeySettings;
}

let current: AppServices | undefined;

/** Builds the services from the validated environment and the company details, once, at startup. */
export function configureApp(env: WebEnv, logger: Logger, company: CompanyDetails = COMPANY): AppServices {
  if (current) throw new Error('The app is already configured');
  const legal = legalDetailsOf(company);
  const keys: KeySettings = { mode: env.DEPLOYMENT_MODE, appKeys: appKeysOf(env), sealKey: env.PROVIDER_KEY_ENCRYPTION_KEY };
  current = { origin: env.ORIGIN, adminEmails: env.ADMIN_EMAILS, totpKey: env.TOTP_ENCRYPTION_KEY, mailer: createMailer(env.SMTP_URL, env.EMAIL_FROM, logger), rp: relyingPartyFor(env.ORIGIN), legal, keys };
  if (legal.missing.length > 0) logger.error({ missing: legal.missing }, 'Company details not filled in: the privacy policy and terms show them as missing. Set them in src/lib/server/company.ts');
  const withoutAppKey = PROVIDER_IDS.filter(provider => !(provider in keys.appKeys));
  if (keys.mode === 'hosted' && withoutAppKey.length > 0) logger.warn({ providers: withoutAppKey }, 'Hosted providers with no app key stay off for every workspace not on the lifetime plan');
  logger.debug({ origin: env.ORIGIN, admins: env.ADMIN_EMAILS.length, mode: keys.mode, appKeys: Object.keys(keys.appKeys) }, 'App services configured');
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
