import { loadList, markAction } from '#lib/server/map/requests.js';
import { markOpening, openingQuery, openingsOf } from '#lib/server/openings/leads.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadList(event, 'jobs', openingQuery, ({ db, logger }, workspaceId, query) => openingsOf(db, logger, workspaceId, query));

export const actions: Actions = { mark: markAction('jobs', markOpening, 'opening') };
