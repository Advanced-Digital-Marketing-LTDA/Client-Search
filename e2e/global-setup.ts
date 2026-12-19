import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMailCatcher } from '../src/lib/server/testing/mail-catcher.js';

/**
 * Starts the local mail catcher the app under test sends to (its SMTP_URL must be smtp://127.0.0.1:E2E_SMTP_PORT) and
 * writes each message to a folder the test workers read.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = Number(process.env.E2E_SMTP_PORT);
  if (!Number.isInteger(port) || port <= 0) throw new Error('Set E2E_SMTP_PORT to the port in the app’s SMTP_URL, for example 2525');
  const mailbox = mkdtempSync(join(tmpdir(), 'clientsearch-e2e-mail-'));
  process.env.E2E_MAILBOX_DIR = mailbox;
  let count = 0;
  const catcher = await startMailCatcher({ port, onMessage: mail => writeFileSync(join(mailbox, `${String((count += 1)).padStart(6, '0')}.json`), JSON.stringify(mail)) });
  return () => catcher.close();
}
