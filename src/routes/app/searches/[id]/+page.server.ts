import { pathId } from '#lib/server/path-id.js';
import { draftAction, loadBuilder, saveAction } from '#lib/server/search-actions.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = event => loadBuilder(event, pathId(event));

export const actions: Actions = {
  draft: draftAction,
  save: event => saveAction(event, pathId(event))
};
