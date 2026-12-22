import { describe, expect, it } from 'vitest';
import { formError, unlessMailFails } from './forms.js';
import { MailNotSent } from './mail/mailer.js';
import { captureLogs } from './testing/log-capture.js';

describe('unlessMailFails', () => {
  const failure = formError(503, 'The email was not sent.');

  it('returns what the step returns when it sends its email', async () => {
    const logs = captureLogs();
    expect(await unlessMailFails(logs.logger, 'Not sent', {}, failure, async () => 'changed')).toBe('changed');
    expect(logs.lines()).toEqual([]);
  });

  it('turns a refused email into the failure and logs it at error with its context', async () => {
    const logs = captureLogs();
    const refused = new MailNotSent('change_email', 'Mailbox unavailable', 'EENVELOPE', 550, false);
    expect(
      await unlessMailFails(logs.logger, 'Email change not started: the email was not sent', { userId: 'u1' }, failure, async () => {
        throw refused;
      })
    ).toBe(failure);
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Email change not started: the email was not sent', userId: 'u1', err: { type: 'MailNotSent', purpose: 'change_email', responseCode: 550 } }]);
  });

  it('rethrows any other error untouched and logs nothing', async () => {
    const logs = captureLogs();
    const broken = new Error('database down');
    await expect(
      unlessMailFails(logs.logger, 'Not sent', {}, failure, async () => {
        throw broken;
      })
    ).rejects.toBe(broken);
    expect(logs.lines()).toEqual([]);
  });
});
