import { expect, it } from 'vitest';
import { appServices, configureApp } from './app.js';
import type { CompanyDetails } from './company.js';
import { appEnv } from './testing/app-env.js';
import { CHECKED_TEST_COMPANY, TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

// Its own file, since the app is configured once per process.
it('refuses to start while any company detail is missing, naming it, and starts once all are filled in', () => {
  const env = appEnv({ DEPLOYMENT_MODE: 'self-hosted' });
  const logs = captureLogs();
  for (const field of Object.keys(TEST_COMPANY) as (keyof CompanyDetails)[]) {
    for (const value of ['', null]) {
      expect(() => configureApp(env, logs.logger, { ...TEST_COMPANY, [field]: value })).toThrow(new RegExp(`^Invalid company details in src/lib/server/company\\.ts: ${field}: [^;]+$`));
      expect(() => appServices()).toThrow('App services were used before the server configured them');
    }
  }
  expect(configureApp(env, logs.logger, TEST_COMPANY).legal).toEqual(CHECKED_TEST_COMPANY);
  expect(logs.lines().map(line => line.msg)).toEqual(['App services configured']);
});
