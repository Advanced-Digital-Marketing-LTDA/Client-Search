import base from './stryker.config.mjs';

/** Pull request run: only the changed files, and every mutant in them must be killed. */
export default { ...base, incremental: false, thresholds: { ...base.thresholds, break: 100 } };
