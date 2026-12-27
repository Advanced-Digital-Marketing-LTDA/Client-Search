import { companiesOf, companyQuery } from '#lib/server/instagram/leads.js';
import { loadList, markAction } from '#lib/server/map/requests.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadList(event, 'instagram', companyQuery, ({ db, logger }, workspaceId, query) => companiesOf(db, logger, workspaceId, query));

export const actions: Actions = { mark: markAction('instagram') };
