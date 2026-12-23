import base from './stryker.config.mjs';

export const reportFile = 'reports/mutation-changed.json';

/** Pull request run: only the changed files, which must score at least 80%. */
export default { ...base, incremental: false, reporters: [...base.reporters, 'json'], jsonReporter: { fileName: reportFile }, thresholds: { ...base.thresholds, break: 80 } };
