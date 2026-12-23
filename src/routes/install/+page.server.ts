import { appServices } from '#lib/server/app.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  const download = appServices().android?.download ?? null;
  locals.log.debug({ download }, 'Ways to install the app shown');
  return { download };
};
