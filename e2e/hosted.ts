/** The second app the suite uses, which runs as the hosted service. */
export const hosted = process.env.HOSTED_APP_URL ?? '';
if (hosted === '') throw new Error('Set HOSTED_APP_URL to an app running with DEPLOYMENT_MODE=hosted, for example http://localhost:4333');
