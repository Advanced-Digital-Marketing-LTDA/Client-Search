import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CaughtMail } from '../src/lib/server/testing/mail-catcher.js';

/** The newest email to an address with this subject, waiting up to ten seconds for the app to send it. */
export async function waitForMail(to: string, subject: string): Promise<CaughtMail> {
  const mailbox = process.env.E2E_MAILBOX_DIR;
  if (!mailbox) throw new Error('E2E_MAILBOX_DIR is unset; the global setup did not run');
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = readdirSync(mailbox)
      .sort()
      .reverse()
      .map(name => JSON.parse(readFileSync(join(mailbox, name), 'utf8')) as CaughtMail)
      .find(mail => mail.to.includes(to) && mail.subject === subject);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`No email "${subject}" to ${to} arrived within 10 seconds`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** The path and query of the app link in an email, to open in the page under test. */
export function linkPath(mail: CaughtMail, path: string): string {
  const url = mail.text.match(/https?:\/\/\S+/g)?.map(href => new URL(href)).find(candidate => candidate.pathname === path);
  if (!url) throw new Error(`The email "${mail.subject}" has no link to ${path}`);
  return url.pathname + url.search;
}
