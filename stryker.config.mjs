/** Source files Stryker does not mutate: tests, type declarations, test helpers, the hooks and command entry points that only wire modules together, and the browser-only form helper and passkey calls, whose answer handling lives in passkey-answers.ts and is mutated. The E2E suite covers the hooks and the browser helpers; the CI container job runs both commands from the built image against a real Postgres. */
export const unmutated = ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/lib/server/testing/**', 'src/hooks.client.ts', 'src/hooks.server.ts', 'src/cli/**', 'src/lib/forms.ts', 'src/lib/passkeys.ts'];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  ignoreStatic: true,
  vitest: { configFile: 'vite.config.ts' },
  mutate: ['src/**/*.ts', ...unmutated.map(pattern => `!${pattern}`)],
  reporters: ['clear-text', 'progress', 'html'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  thresholds: { high: 90, low: 80, break: 80 },
  incremental: true,
  incrementalFile: 'reports/stryker-incremental.json',
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always'
};
