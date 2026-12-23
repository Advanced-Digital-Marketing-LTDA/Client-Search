import { loadClientForm, saveClientAction } from '#lib/server/client-actions.js';
import { pathId } from '#lib/server/path-id.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadClientForm(event, pathId(event));

export const actions: Actions = { default: event => saveClientAction(event, pathId(event)) };
