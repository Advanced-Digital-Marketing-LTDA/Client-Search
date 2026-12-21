import { expect, it } from 'vitest';
import { configureApp } from './app.js';
import { appEnv } from './testing/app-env.js';
import { TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

// Its own file, since the app is configured once per process.
it('logs no missing company details once all are filled in, as in the test company fixture', () => {
  const logs = captureLogs();
  expect(configureApp(appEnv({ DEPLOYMENT_MODE: 'self-hosted' }), logs.logger, TEST_COMPANY).legal.missing).toEqual([]);
  expect(logs.lines().map(line => line.msg)).toEqual(['App services configured']);
});
