import { describe, expect, it } from 'vitest';
import { appServices, configureApp } from './app.js';
import { LEGAL_ENV } from './testing/legal-env.js';
import { loadWebEnv } from './env.js';
import { legalDetailsOf } from './legal.js';
import { captureLogs } from './testing/log-capture.js';

describe('app services', () => {
  it('refuses use before the server configures them, configures once, and refuses a second configuration', () => {
    expect(() => appServices()).toThrow('App services were used before the server configured them');
    const env = loadWebEnv({
      ORIGIN: 'https://app.clientsearch.example',
      SOURCE_COMMIT: 'local',
      DATABASE_URL: 'postgres://app:secret@127.0.0.1:5432/clientsearch?sslmode=disable',
      SMTP_URL: 'smtp://127.0.0.1:2525',
      EMAIL_FROM: 'ClientSearch <alerts@clientsearch.example>',
      TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      ADMIN_EMAILS: 'one@clientsearch.example,two@clientsearch.example',
      ADDRESS_HEADER: 'X-Forwarded-For',
      ...LEGAL_ENV
    });
    const logs = captureLogs();
    const services = configureApp(env, logs.logger);
    expect(services).toMatchObject({ origin: 'https://app.clientsearch.example', adminEmails: ['one@clientsearch.example', 'two@clientsearch.example'], totpKey: Buffer.alloc(32, 7), rp: { id: 'app.clientsearch.example', origin: 'https://app.clientsearch.example' }, legal: legalDetailsOf(env) });
    expect(appServices()).toBe(services);
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'App services configured', origin: 'https://app.clientsearch.example', admins: 2 }]);
    expect(() => configureApp(env, logs.logger)).toThrow('The app is already configured');
  });
});
