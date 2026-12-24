import type { Socket } from 'node:net';
import { simpleParser, type ParsedMail } from 'mailparser';
import { SMTPServer } from 'smtp-server';

export interface CaughtMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  /** Where the message says its reader unsubscribes, for one that says so. */
  unsubscribe?: string;
}

/** What a test reads of a message the server took for these addresses. */
function caughtMail(parsed: ParsedMail, to: string[]): CaughtMail {
  return {
    from: parsed.from?.text ?? '',
    to,
    subject: parsed.subject ?? '',
    text: parsed.text ?? '',
    html: typeof parsed.html === 'string' ? parsed.html : '',
    unsubscribe: (parsed.headers.get('list') as { unsubscribe?: { url?: string } } | undefined)?.unsubscribe?.url
  };
}

export interface MailCatcher {
  url: string;
  port: number;
  messages: () => CaughtMail[];
  /** The newest message to an address, waiting up to five seconds for it to arrive. */
  waitFor: (to: string, subject?: string) => Promise<CaughtMail>;
  close: () => Promise<void>;
}

export interface MailCatcherOptions {
  port?: number;
  /** The loopback address to listen on; 127.0.0.2 stands in for another machine, since the app only trusts 127.0.0.1. */
  host?: string;
  /** Which addresses the server refuses with a 550, to test how a refused recipient is handled. */
  refuse?: (address: string) => boolean;
  /** What the server does once it has a whole message, when it does not take it: answer a 451, or cut the connection without an answer, so the sender can't tell whether it was taken. */
  onceSent?: 'refuse' | 'cut';
  onMessage?: (mail: CaughtMail) => void;
}

/**
 * A real SMTP server on this machine that keeps what it receives: the local stand-in for the mail provider in tests.
 * It accepts any login and offers no TLS, which the app allows only for a server on this machine.
 */
export async function startMailCatcher({ port = 0, host = '127.0.0.1', refuse = () => false, onceSent, onMessage }: MailCatcherOptions = {}): Promise<MailCatcher> {
  const caught: CaughtMail[] = [];
  const sockets = new Map<number | undefined, Socket>();
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    // Looking up the name of this machine took 1.5 seconds a message on a Windows machine whose DNS did not answer.
    disableReverseLookup: true,
    onAuth: (_auth, _session, done) => done(null, { user: 'test' }),
    onRcptTo: (address, _session, done) => (refuse(address.address) ? done(Object.assign(new Error('Mailbox unavailable'), { responseCode: 550 })) : done()),
    onData: (stream, session, done) => {
      simpleParser(stream).then(
        parsed => {
          const mail = caughtMail(parsed, session.envelope.rcptTo.map(rcpt => rcpt.address));
          caught.push(mail);
          onMessage?.(mail);
          if (onceSent === 'refuse') done(Object.assign(new Error('Try again later'), { responseCode: 451 }));
          else if (onceSent === 'cut') sockets.get(session.remotePort)!.destroy();
          else done();
        },
        (err: unknown) => done(err instanceof Error ? err : new Error(String(err)))
      );
    }
  });
  server.server.on('connection', (socket: Socket) => sockets.set(socket.remotePort, socket));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.server.address();
  if (address === null || typeof address === 'string') throw new Error('The mail catcher has no port');
  return {
    url: `smtp://${host}:${address.port}`,
    port: address.port,
    messages: () => [...caught],
    async waitFor(to, subject) {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const found = caught.findLast(mail => mail.to.includes(to) && (subject === undefined || mail.subject === subject));
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`No email to ${to}${subject === undefined ? '' : ` with subject "${subject}"`} arrived within 5 seconds`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

/** The first link in an email's text that goes to a path of the app, with its token. */
export function linkIn(mail: CaughtMail, path: string): URL {
  const match = mail.text.match(/https?:\/\/\S+/g)?.map(href => new URL(href)).find(url => url.pathname === path);
  if (!match) throw new Error(`The email "${mail.subject}" has no link to ${path}`);
  return match;
}
