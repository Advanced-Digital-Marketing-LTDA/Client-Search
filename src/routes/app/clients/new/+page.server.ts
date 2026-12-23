import { loadClientForm, saveClientAction } from '#lib/server/client-actions.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadClientForm(event, null);

export const actions: Actions = { default: event => saveClientAction(event, null) };
