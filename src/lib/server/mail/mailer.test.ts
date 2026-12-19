import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { createMailer, smtpOptions } from './mailer.js';

let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher({ refuse: ['nobody@clientsearch.example'] });
});
afterAll(() => catcher.close());

const mail = { to: 'person@clientsearch.example', subject: 'Hello', text: 'Plain body', html: '<p>Html body</p>' };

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

  it('fails loudly when the server refuses the recipient', async () => {
    await expect(createMailer(catcher.url, 'alerts@clientsearch.example', captureLogs().logger).send({ ...mail, to: 'nobody@clientsearch.example' }, 'test')).rejects.toThrow(/550/);
  });

  it('fails loudly when no mail server answers', async () => {
    await expect(createMailer('smtp://127.0.0.1:1', 'alerts@clientsearch.example', captureLogs().logger).send(mail, 'test')).rejects.toThrow(/ECONNREFUSED/);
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
