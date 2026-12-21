import { expect, it } from 'vitest';
import { configureApp } from './app.js';
import { PROVIDERS } from './providers/registry.js';
import { appEnv } from './testing/app-env.js';
import { TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

// Its own file, since the app is configured once per process.
it('warns of no provider on the hosted service once every app key is set', () => {
  const everyKey = Object.fromEntries(Object.values(PROVIDERS).flatMap(provider => provider.fields.map(field => [field.env, `${field.env.toLowerCase()}-value`])));
  const logs = captureLogs();
  configureApp(appEnv({ DEPLOYMENT_MODE: 'hosted', ...everyKey }), logs.logger, TEST_COMPANY);
  expect(logs.lines().map(line => line.msg)).toEqual(['App services configured']);
});
