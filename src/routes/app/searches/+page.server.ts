import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { failedEmails } from '#lib/server/alerts/email.js';
import { pauseEmails } from '#lib/server/alerts/settings.js';
import { appServices } from '#lib/server/app.js';
import { waitForCredits } from '#lib/server/billing/accounts.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { clientsOf } from '#lib/server/clients.js';
import { providerKeyStatus } from '#lib/server/providers/keys.js';
import { deleteSearch, keylessOf, pauseSearch, searchesOf, type SavedSearch } from '#lib/server/runner/searches.js';
import { searchWorkspace } from '#lib/server/search-actions.js';
import { creditsOf, emailText, FREQUENCY_LABELS, takesCredits } from '#lib/server/search-builder.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchWorkspace(event);
  const credits = takesCredits(appServices().keys, workspace);
  const { db } = webDatabase();
  const saved = await searchesOf(db, event.locals.log, workspace.id);
  // On a hosted plan the keys are the app's, which its user can do nothing about.
  const keys = credits ? null : await providerKeyStatus(db, event.locals.log, appServices().keys, workspace.id);
  const clients = await clientsOf(db, event.locals.log, workspace.id);
  const failed = await failedEmails(db, event.locals.log, workspace.id, new Date());
  const estimateOf = (search: SavedSearch) => {
    const { credits, perPost } = creditsOf([search]);
    return { credits, perPost };
  };
  return {
    wait: credits ? await waitForCredits(db, workspace.id) : ('none' as const),
    searches: saved.map(search => ({
      id: search.id,
      name: search.name,
      offer: search.offer,
      phrases: search.phrases.length,
      frequency: FREQUENCY_LABELS[search.frequency],
      paused: search.pausedAt !== null,
      keyless: keys ? keylessOf(keys, search.routes) : [],
      estimate: credits ? estimateOf(search) : null,
      client: clients.find(client => client.id === search.clientId)?.name ?? null,
      notifies: search.notifySince !== null,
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
const changeEmails = (event: RequestEvent, pause: boolean) => change(event, (workspaceId, searchId) => pauseEmails(webDatabase().db, event.locals.log, workspaceId, searchId, pause, new Date()), 'That search does not email its finds any more.');

export const actions: Actions = {
  pause: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, new Date())),
  resume: event => change(event, (workspaceId, searchId) => pauseSearch(webDatabase().db, event.locals.log, workspaceId, searchId, null)),
  pauseEmails: event => changeEmails(event, true),
  resumeEmails: event => changeEmails(event, false),
  delete: event => change(event, (workspaceId, searchId) => deleteSearch(webDatabase().db, event.locals.log, workspaceId, searchId))
};
