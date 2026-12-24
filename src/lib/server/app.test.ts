import { describe, expect, it } from 'vitest';
import { appServices, configureApp } from './app.js';
import { loadWebEnv } from './env.js';
import { TEST_PUSH, TEST_PUSH_PRIVATE_KEY } from './testing/alerts.js';
import { TEST_COMPANY, CHECKED_TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';
import { TEST_STRIPE_KEY, TEST_WEBHOOK_SECRET } from './testing/stripe.js';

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
      PUSH_PRIVATE_KEY: TEST_PUSH_PRIVATE_KEY.toString('base64'),
      ADMIN_EMAILS: 'one@clientsearch.example,two@clientsearch.example',
      FREE_ACCOUNT_EMAILS: 'free@clientsearch.example',
      ADDRESS_HEADER: 'X-Forwarded-For',
      DEPLOYMENT_MODE: 'hosted',
      PROVIDER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
      PERPLEXITY_API_KEY: 'pplx-app',
      BRIGHT_DATA_API_KEY: 'bd-app',
      BRIGHT_DATA_ZONE: 'serp',
      STRIPE_SECRET_KEY: TEST_STRIPE_KEY,
      STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET
    });
    const logs = captureLogs();
    const services = configureApp(env, logs.logger, { ...TEST_COMPANY, dpoName: null, hosting: null });
    expect(services).toMatchObject({ origin: 'https://app.clientsearch.example', adminEmails: ['one@clientsearch.example', 'two@clientsearch.example'], freeEmails: ['free@clientsearch.example'], totpKey: Buffer.alloc(32, 7), pushKey: TEST_PUSH.publicKey, rp: { id: 'app.clientsearch.example', origin: 'https://app.clientsearch.example' }, legal: { details: { ...CHECKED_TEST_COMPANY, dpoName: null, hosting: null }, missing: ['dpoName', 'hosting'] } });
    expect(services.keys).toEqual({ mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx-app' }, brightdata: { apiKey: 'bd-app', zone: 'serp' } }, sealKey: Buffer.alloc(32, 9) });
    expect(services.billing).toEqual({ ask: expect.any(Function), webhookSecret: TEST_WEBHOOK_SECRET });
    expect(appServices()).toBe(services);
    expect(logs.lines()).toMatchObject([
      { level: 50, msg: 'Company details not filled in: the privacy policy and terms show them as missing. Set them in src/lib/server/company.ts', missing: ['dpoName', 'hosting'] },
      { level: 40, msg: 'Hosted providers with no app key stay off for every workspace not on the lifetime plan', providers: ['xai', 'dataforseo', 'gemini', 'parallel', 'youcom', 'brave', 'tavily', 'exa', 'anthropic', 'telegram'] },
      { level: 20, msg: 'App services configured', origin: 'https://app.clientsearch.example', admins: 2, freeAccounts: 1, mode: 'hosted', appKeys: ['perplexity', 'brightdata'] }
    ]);
    expect(() => configureApp(env, logs.logger)).toThrow('The app is already configured');
  });
});
