import { json } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { httpError } from '#lib/server/http-error.js';
import type { RequestHandler } from './$types';

/** Tells Android which app may open this site's links and show its pages without the browser's address bar. */
export const GET: RequestHandler = ({ locals }) => {
  const { android } = appServices();
  if (android === null) {
    locals.log.info('No Android app to vouch for: ANDROID_CERT_SHA256 is not set');
    httpError(locals, 404, 'Not Found');
  }
  const { packageName, certificate } = android;
  locals.log.debug({ packageName }, 'Android app vouched for');
  return json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: packageName, sha256_cert_fingerprints: [certificate] } }]);
};
