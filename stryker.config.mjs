/** Source files Stryker does not mutate: tests, type declarations, test helpers and the hooks and command entry points that only wire modules together. The E2E suite covers the hooks; the CI container job runs both commands from the built image against a real Postgres. */
export const unmutated = ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/lib/server/testing/**', 'src/hooks.client.ts', 'src/hooks.server.ts', 'src/cli/**'];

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
