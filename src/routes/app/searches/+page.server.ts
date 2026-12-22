import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { deleteSearch, pauseSearch, searchesOf, type SavedSearch } from '#lib/server/runner/searches.js';
import { searchWorkspace } from '#lib/server/search-actions.js';
import { creditsOf, FREQUENCY_LABELS, takesCredits } from '#lib/server/search-builder.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchWorkspace(event);
  const credits = takesCredits(appServices().keys, workspace);
  const saved = await searchesOf(webDatabase().db, event.locals.log, workspace.id);
  const estimateOf = (search: SavedSearch) => {
    const { credits, perPost } = creditsOf([search]);
    return { credits, perPost };
  };
  return {
    searches: saved.map(search => ({ id: search.id, name: search.name, offer: search.offer, phrases: search.phrases.length, frequency: FREQUENCY_LABELS[search.frequency], paused: search.pausedAt !== null, estimate: credits ? estimateOf(search) : null }))
  };
};

const searchForm = z.object({ search: z.uuid('Pick a search from the list.') });

/** Makes one change to the search a form names, when it is the workspace's own. */
async function change(event: RequestEvent, make: (workspaceId: string, searchId: string) => Promise<boolean>) {
  const workspace = await searchWorkspace(event);
  const form = await readForm(event.request, searchForm);
  if (!form.ok) return form.failure;
  if (!(await make(workspace.id, form.data.search))) return formError(404, 'That search is not there any more.');
  return { changed: true };
}

export const actions: Actions = {
  pause: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, new Date())),
  resume: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, null)),
  delete: event => change(event, (workspaceId, searchId) => deleteSearch(webDatabase().db, event.locals.log, workspaceId, searchId))
};
