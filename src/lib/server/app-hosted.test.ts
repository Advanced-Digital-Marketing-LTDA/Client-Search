import { expect, it } from 'vitest';
import { configureApp } from './app.js';
import { PROVIDER_IDS, PROVIDERS } from './providers/registry.js';
import { appEnv } from './testing/app-env.js';
import { TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

// Its own file, since the app is configured once per process.
it('runs every provider on the app’s keys and logs no warning, once every app key is set on the hosted service', () => {
  const everyKey = Object.fromEntries(Object.values(PROVIDERS).flatMap(provider => provider.fields.map(field => [field.env, `${field.env.toLowerCase()}-value`])));
  const logs = captureLogs();
  const { keys } = configureApp(appEnv({ DEPLOYMENT_MODE: 'hosted', ...everyKey }), logs.logger, TEST_COMPANY);
  expect(Object.keys(keys.appKeys)).toEqual(PROVIDER_IDS);
  expect(logs.lines().map(line => line.msg)).toEqual(['App services configured']);
});
