import { legalPage } from '#lib/server/legal-page.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = event => legalPage(event, 'en');
