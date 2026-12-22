import { createTransport } from 'nodemailer';
import type { Logger } from 'pino';
import { smtpAllowsPlainText } from '../env.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Where the reader unsubscribes, for an email they can; mail apps show it as a button. */
  unsubscribe?: string;
}

export interface Mailer {
  /** Sends one email and resolves once the server has accepted it for the recipient; any refusal throws. */
  send(mail: Mail, purpose: string): Promise<void>;
}

/** Transport settings for a validated SMTP_URL: TLS from the start for smtps://, STARTTLS required for smtp:// except to this machine. */
export function smtpOptions(value: string) {
  const url = new URL(value);
  const secure = url.protocol === 'smtps:';
  return {
    host: url.hostname.replace(/[[\]]/g, ''),
    port: url.port === '' ? (secure ? 465 : 587) : Number(url.port),
    secure,
    requireTLS: !secure && !smtpAllowsPlainText(value),
    auth: url.username === '' ? undefined : { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000
  };
}

/** Replaces anything shaped like an email address, which SMTP servers often echo in their refusals. */
export function withoutAddresses(text: string): string {
  return text.replace(/[^\s<>@]+@[^\s<>"']+/g, '[address]');
}

/**
 * A send the mail server refused or the connection broke; it carries no recipient. `mayHaveArrived` is true when the
 * connection broke once the message was on its way: the server may have taken it, so sending it again may send it twice.
 */
export class MailNotSent extends Error {
  constructor(
    readonly purpose: string,
    reason: string,
    readonly code: string | undefined,
    readonly responseCode: number | undefined,
    readonly mayHaveArrived: boolean
  ) {
    super(`The ${purpose} email was not sent: ${reason}`);
    this.name = 'MailNotSent';
  }
}

export function createMailer(smtpUrl: string, from: string, logger: Logger): Mailer {
  const options = smtpOptions(smtpUrl);
  const { host, port } = options;
  return {
    async send({ unsubscribe, ...mail }, purpose) {
      logger.debug({ purpose, host, port }, 'Sending email');
      // smtpOptions requires TLS (smtps, or STARTTLS on smtp) for every host but loopback.
      const transport = createTransport(options); // NOSONAR
      let messageOnItsWay = false;
      // Nodemailer starts to read the message once the server has accepted its recipient and asked for it.
      transport.use('stream', ({ message }, done) => {
        message.processFunc(input => input.once('resume', () => (messageOnItsWay = true)));
        done();
      });
      const info = await transport.sendMail({ from, ...mail, list: unsubscribe === undefined ? undefined : { unsubscribe } }).catch((cause: unknown) => {
        // Nodemailer rejects with an Error that lists the recipients, so only its code and a redacted message go on.
        const failure = cause as Error & { code?: string; responseCode?: number };
        const err = new MailNotSent(purpose, withoutAddresses(failure.message), failure.code, failure.responseCode, messageOnItsWay && failure.responseCode === undefined);
        logger.warn({ err, purpose, host, port, mayHaveArrived: err.mayHaveArrived }, 'Email not sent');
        throw err;
      });
      logger.debug({ purpose, messageId: info.messageId }, 'Email sent');
    }
  };
}
