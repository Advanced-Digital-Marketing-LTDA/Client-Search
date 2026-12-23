import { draftAction, loadBuilder, previewAction, saveAction } from '#lib/server/search-actions.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadBuilder(event, null, event.url.searchParams.get('client'));

export const actions: Actions = {
  draft: draftAction,
  preview: previewAction,
  save: event => saveAction(event, null)
};
