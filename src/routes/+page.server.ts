import { appServices } from '#lib/server/app.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  const sells = appServices().billing !== null;
  const signedIn = locals.session?.stage === 'signed_in';
  locals.log.debug({ sells, signedIn }, 'Home page shown');
  return { sells, signedIn };
};
