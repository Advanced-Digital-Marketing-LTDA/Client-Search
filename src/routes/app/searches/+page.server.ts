import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { failedEmails } from '#lib/server/alerts/email.js';
import { pauseEmails } from '#lib/server/alerts/settings.js';
import { appServices } from '#lib/server/app.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { clientsOf } from '#lib/server/clients.js';
import { deleteSearch, pauseSearch, searchesOf, type SavedSearch } from '#lib/server/runner/searches.js';
import { searchWorkspace } from '#lib/server/search-actions.js';
import { creditsOf, emailText, FREQUENCY_LABELS, slowedText, takesCredits, waitsOf } from '#lib/server/search-builder.js';
import { suggestedSubreddits } from '#lib/server/subreddits.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchWorkspace(event);
  const credits = takesCredits(appServices().keys, workspace);
  const { db } = webDatabase();
  const saved = await searchesOf(db, event.locals.log, workspace.id);
  const { wait, keylessFor } = await waitsOf(db, event.locals.log, appServices().keys, workspace);
  const clients = await clientsOf(db, event.locals.log, workspace.id);
  const failed = await failedEmails(db, event.locals.log, workspace.id, new Date());
  const suggested = await suggestedSubreddits(db, event.locals.log, workspace.id);
  const estimateOf = (search: SavedSearch) => {
    const { credits, perPost } = creditsOf([search]);
    return { credits, perPost };
  };
  return {
    wait,
    searches: saved.map(search => ({
      id: search.id,
      name: search.name,
      offer: search.offer,
      phrases: search.phrases.length,
      rotates: search.rotates === true && search.routes.length > 0,
      /** Whether it has no search engine, so its schedule counts for nothing. */
      freeOnly: search.routes.length === 0,
      frequency: FREQUENCY_LABELS[search.frequency],
      slowed: slowedText(search),
      paused: search.pausedAt !== null,
      keyless: keylessFor(search),
      estimate: credits && search.routes.length > 0 ? estimateOf(search) : null,
      client: clients.find(client => client.id === search.clientId)?.name ?? null,
      notifies: search.notifySince !== null,
      subreddits: suggested.get(search.id) ?? [],
      emails: emailText(search),
      emailsPaused: search.emailPausedAt !== null,
      emailFailedAt: failed.get(search.id) ?? null
    }))
  };
};

const searchForm = z.object({ search: z.uuid('Pick a search from the list.') });

/** Makes one change to the search a form names, when it is the workspace's own; `refused` says why nothing changed. */
async function change(event: RequestEvent, make: (workspaceId: string, searchId: string) => Promise<boolean>, refused = 'That search is not there any more.') {
  const workspace = await searchWorkspace(event);
  const form = await readForm(event.request, searchForm);
  if (!form.ok) return form.failure;
  if (!(await make(workspace.id, form.data.search))) return formError(404, refused);
  return { changed: true };
}

/** Pauses or resumes the emails of the search a form names. */
const changeEmails = (event: RequestEvent, pause: boolean) => change(event, (workspaceId, searchId) => pauseEmails(webDatabase().db, event.locals.log, { workspaceId, id: searchId }, { pause, now: new Date() }), 'That search does not email its finds any more.');

export const actions: Actions = {
  pause: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, { paused: true, now: new Date() })),
  resume: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, { paused: false, now: new Date() })),
  pauseEmails: event => changeEmails(event, true),
  resumeEmails: event => changeEmails(event, false),
  delete: event => change(event, (workspaceId, searchId) => deleteSearch(webDatabase().db, event.locals.log, workspaceId, searchId))
};
