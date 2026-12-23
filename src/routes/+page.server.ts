import { appServices } from '#lib/server/app.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  const sells = appServices().billing !== null;
  locals.log.debug({ sells }, 'Home page shown');
  return { sells };
};
