import { appServices } from '#lib/server/app.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => ({ sells: appServices().billing !== null });
