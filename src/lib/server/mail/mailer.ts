import { createTransport } from 'nodemailer';
import type { Logger } from 'pino';
import { smtpAllowsPlainText } from '../env.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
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

export function createMailer(smtpUrl: string, from: string, logger: Logger): Mailer {
  const options = smtpOptions(smtpUrl);
  const transport = createTransport(options);
  const { host, port } = options;
  return {
    async send(mail, purpose) {
      logger.debug({ purpose, host, port }, 'Sending email');
      const info = await transport.sendMail({ from, ...mail });
      const rejected = info.rejected ?? [];
      if (rejected.length > 0 || !(info.accepted ?? []).includes(mail.to)) {
        throw new Error(`The mail server did not accept the ${purpose} email: ${String(info.response)}`);
      }
      logger.debug({ purpose, messageId: info.messageId }, 'Email sent');
    }
  };
}
