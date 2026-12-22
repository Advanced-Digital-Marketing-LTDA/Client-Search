import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { createMailer, smtpOptions, withoutAddresses } from './mailer.js';

let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher({ refuse: address => address === 'nobody@clientsearch.example' });
});
afterAll(() => catcher.close());

const mail = { to: 'person@clientsearch.example', subject: 'Hello', text: 'Plain body', html: '<p>Html body</p>' };

describe('withoutAddresses', () => {
  it('hides every email address a server echoes back, and keeps the rest', async () => {
    expect(withoutAddresses('550 5.1.1 <nobody@clientsearch.example>: Recipient address rejected')).toBe('550 5.1.1 <[address]>: Recipient address rejected');
    await fc.assert(
      fc.property(fc.emailAddress(), fc.string(), fc.string(), (address, before, after) => {
        expect(withoutAddresses(`${before} ${address} ${after}`)).not.toContain(address);
      })
    );
  });
});

describe('smtpOptions', () => {
  it('uses TLS from the start for smtps:// and requires STARTTLS for smtp:// to another machine', () => {
    expect(smtpOptions('smtps://mailer:p%40ss@smtp.example')).toEqual({ host: 'smtp.example', port: 465, secure: true, requireTLS: false, auth: { user: 'mailer', pass: 'p@ss' }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 });
    expect(smtpOptions('smtp://relay.example')).toMatchObject({ host: 'relay.example', port: 587, secure: false, requireTLS: true, auth: undefined });
    expect(smtpOptions('smtp://relay.example:25')).toMatchObject({ port: 25, requireTLS: true });
    expect(smtpOptions('smtp://[::1]:2525')).toMatchObject({ host: '::1', port: 2525, secure: false, requireTLS: false });
    expect(smtpOptions('smtps://127.0.0.1:2465')).toMatchObject({ port: 2465, secure: true, requireTLS: false });
  });
});

describe('createMailer', () => {
  it('sends text and HTML from the configured sender and logs the message id, not the recipient', async () => {
    const capture = captureLogs();
    await createMailer(catcher.url, 'ClientSearch <alerts@clientsearch.example>', capture.logger).send(mail, 'test');
    expect(await catcher.waitFor(mail.to, 'Hello')).toEqual({ from: '"ClientSearch" <alerts@clientsearch.example>', to: [mail.to], subject: 'Hello', text: 'Plain body', html: '<p>Html body</p>' });
    expect(capture.lines()).toMatchObject([
      { level: 20, msg: 'Sending email', purpose: 'test', host: '127.0.0.1', port: catcher.port },
      { level: 20, msg: 'Email sent', purpose: 'test', messageId: expect.stringMatching(/^<.+@.+>$/) }
    ]);
    expect(capture.raw()).not.toContain(mail.to);
  });

  it('tells mail apps where the reader unsubscribes, for an email that says so', async () => {
    const unsubscribe = 'https://app.clientsearch.example/email-alerts?token=a&do=stop';
    await createMailer(catcher.url, 'alerts@clientsearch.example', captureLogs().logger).send({ ...mail, subject: 'Finds', unsubscribe }, 'test');
    expect(await catcher.waitFor(mail.to, 'Finds')).toMatchObject({ text: 'Plain body', unsubscribe });
  });

  it('fails loudly when the server refuses the recipient, logging the purpose and server but not the recipient', async () => {
    const logs = captureLogs();
    const sent = createMailer(catcher.url, 'alerts@clientsearch.example', logs.logger).send({ ...mail, to: 'nobody@clientsearch.example' }, 'test');
    await expect(sent).rejects.toMatchObject({ name: 'MailNotSent', purpose: 'test', code: 'EENVELOPE', responseCode: 550, mayHaveArrived: false, message: expect.stringMatching(/^The test email was not sent: .*550/) });
    expect(JSON.stringify(await sent.catch((err: unknown) => ({ ...(err as object), message: (err as Error).message })))).not.toContain('nobody@clientsearch.example');
    const failed = logs.lines().filter(line => line.msg === 'Email not sent');
    expect(failed).toMatchObject([{ level: 40, purpose: 'test', host: '127.0.0.1', port: catcher.port, err: { message: expect.stringMatching(/550/) } }]);
    expect(JSON.stringify(logs.lines())).not.toContain('nobody@clientsearch.example');
  });

  it('fails loudly when no mail server answers', async () => {
    await expect(createMailer('smtp://127.0.0.1:1', 'alerts@clientsearch.example', captureLogs().logger).send(mail, 'test')).rejects.toMatchObject({ mayHaveArrived: false, message: expect.stringMatching(/ECONNREFUSED/) });
  });

  it.each([
    ['cut the connection after it had the message, so it may have taken it', 'cut', true, undefined],
    ['refused the message itself, so it did not take it', 'refuse', false, 451]
  ] as const)('says when the server %s', async (_what, onceSent, mayHaveArrived, responseCode) => {
    const server = await startMailCatcher({ onceSent });
    const logs = captureLogs();
    try {
      await expect(createMailer(server.url, 'alerts@clientsearch.example', logs.logger).send(mail, 'test')).rejects.toMatchObject({ name: 'MailNotSent', mayHaveArrived, responseCode });
      expect(server.messages()).toHaveLength(1);
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Email not sent', mayHaveArrived });
    } finally {
      await server.close();
    }
  });

  it('refuses to send in plain text to another machine', async () => {
    const remote = await startMailCatcher({ host: '127.0.0.2' });
    try {
      await expect(createMailer(remote.url, 'alerts@clientsearch.example', captureLogs().logger).send(mail, 'test')).rejects.toThrow(/STARTTLS/);
      expect(remote.messages()).toEqual([]);
    } finally {
      await remote.close();
    }
  });
});
