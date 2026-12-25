import { draftAction, loadBuilder, painPointsAction, previewAction, saveAction } from '#lib/server/search-actions.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadBuilder(event, null, event.url.searchParams.get('client'));

export const actions: Actions = {
  draft: draftAction,
  painPoints: painPointsAction,
  preview: previewAction,
  save: event => saveAction(event, null)
};
