import { expect, it } from 'vitest';
import { configureApp } from './app.js';
import { loadWebEnv } from './env.js';
import { TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

// Its own file, since the app is configured once per process.
it('logs no missing company details once all are filled in, as in the test company fixture', () => {
  const env = loadWebEnv({
    ORIGIN: 'http://localhost:3000',
    SOURCE_COMMIT: 'local',
    DATABASE_URL: 'postgres://app:secret@127.0.0.1:5432/clientsearch?sslmode=disable',
    SMTP_URL: 'smtp://127.0.0.1:2525',
    EMAIL_FROM: 'ClientSearch <alerts@clientsearch.example>',
    TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    ADMIN_EMAILS: 'one@clientsearch.example',
    DEPLOYMENT_MODE: 'self-hosted',
    PROVIDER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64')
  });
  const logs = captureLogs();
  expect(configureApp(env, logs.logger, TEST_COMPANY).legal.missing).toEqual([]);
  expect(logs.lines().map(line => line.msg)).toEqual(['App services configured']);
});
