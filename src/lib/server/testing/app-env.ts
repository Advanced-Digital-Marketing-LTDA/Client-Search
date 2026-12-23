import { loadWebEnv, type WebEnv } from '../env.js';
import { TEST_STRIPE_KEY, TEST_WEBHOOK_SECRET } from './stripe.js';

/** Settings for configuring the app services in a unit test, with any in `overrides` changed. */
export function appEnv(overrides: Record<string, string | undefined>): WebEnv {
  return loadWebEnv({
    ORIGIN: 'http://localhost:3000',
    SOURCE_COMMIT: 'local',
    DATABASE_URL: 'postgres://app:secret@127.0.0.1:5432/clientsearch?sslmode=disable',
    SMTP_URL: 'smtp://127.0.0.1:2525',
    EMAIL_FROM: 'ClientSearch <alerts@clientsearch.example>',
    TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    ADMIN_EMAILS: 'one@clientsearch.example',
    PUSH_PRIVATE_KEY: Buffer.alloc(32, 8).toString('base64'),
    PROVIDER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    ...(overrides.DEPLOYMENT_MODE === 'hosted' && { STRIPE_SECRET_KEY: TEST_STRIPE_KEY, STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET }),
    ...overrides
  });
}
