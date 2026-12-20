import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { securityEvents } from '../db/schema.js';

export type SecurityEventName =
  | 'sign_up'
  | 'email_verified'
  | 'sign_in_password'
  | 'sign_in_link_sent'
  | 'sign_in_link'
  | 'second_factor_totp'
  | 'second_factor_passkey'
  | 'second_factor_recovery_code'
  | 'password_reset_requested'
  | 'password_reset'
  | 'totp_added'
  | 'totp_removed'
  | 'passkey_added'
  | 'passkey_removed'
  | 'recovery_codes_created'
  | 'recovery_codes_removed'
  | 'sign_out'
  | 'sign_out_everywhere'
  | 'rate_limited'
  | 'terms_accepted'
  | 'email_change_requested'
  | 'email_changed'
  | 'workspace_renamed'
  | 'data_exported'
  | 'account_deleted';

/** Where a request came from, as the audit log records it. */
export interface RequestContext {
  ip: string;
  userAgent: string | null;
}

export interface SecurityEvent {
  event: SecurityEventName;
  succeeded: boolean;
  userId?: string;
  email?: string;
  details?: Record<string, unknown>;
  /** When it happened; the database's clock if left out. */
  at?: Date;
}

/** Writes one entry to the security audit log. A failed write fails the request, so no sign-in goes unrecorded. */
export async function recordEvent(db: Queryable, logger: Logger, context: RequestContext, entry: SecurityEvent): Promise<void> {
  const { at, ...fields } = entry;
  await db.insert(securityEvents).values({ ...fields, createdAt: at, ip: context.ip, userAgent: context.userAgent });
  logger[entry.succeeded ? 'debug' : 'warn']({ event: entry.event, succeeded: entry.succeeded, userId: entry.userId, details: entry.details }, 'Security event recorded');
}
