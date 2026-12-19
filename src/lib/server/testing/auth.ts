import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { AuthDeps } from '../auth/flows.js';
import { startTotpSetup } from '../auth/totp-credentials.js';
import type { Database } from '../db/client.js';
import { createMailer } from '../mail/mailer.js';
import type { CapturedLogs } from './log-capture.js';
import type { MailCatcher } from './mail-catcher.js';

export const ORIGIN = 'https://app.clientsearch.example';
export const CONTEXT = { ip: '203.0.113.7', userAgent: 'vitest' };

/** A unique email for one test, so tests can share a database without seeing each other's rows. */
export function uniqueEmail(label = 'person'): string {
  return `${label}-${randomUUID()}@clientsearch.example`;
}

/** Real sign-in dependencies: the test database, a captured logger and a mailer sending to the local mail catcher. */
export function authDeps(db: Database, logs: CapturedLogs, catcher: MailCatcher, now = new Date()): AuthDeps {
  return { db, logger: logs.logger, mailer: createMailer(catcher.url, 'ClientSearch <alerts@clientsearch.example>', logs.logger), origin: ORIGIN, context: CONTEXT, now };
}

/** Starts an authenticator-app setup for a user who has none turned on, failing the test otherwise. */
export async function startTotp(db: Database, logger: Logger, encryptionKey: Buffer, userId: string): Promise<Buffer> {
  const key = await startTotpSetup(db, logger, encryptionKey, userId);
  if (!key) throw new Error(`user ${userId} already has an authenticator app turned on`);
  return key;
}
