import { leadQuery, leadsOf } from '#lib/server/map/leads.js';
import { loadList, markAction } from '#lib/server/map/requests.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadList(event, 'google', leadQuery, ({ db, logger }, workspaceId, query) => leadsOf(db, logger, workspaceId, query));

export const actions: Actions = { mark: markAction('google') };
