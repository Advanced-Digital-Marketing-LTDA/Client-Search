import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { isAdmin } from '#lib/server/auth/users.js';
import { businessOf } from '#lib/server/business.js';
import { guarded } from '#lib/server/communities.js';
import { webDatabase } from '#lib/server/db/web.js';
import { changeFind, FIND_BUTTONS, type FindButton } from '#lib/server/find-actions.js';
import { findQuery, findsOf } from '#lib/server/finds.js';
import { readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { searchesOf } from '#lib/server/runner/searches.js';
import { inWorkspace, ownedWorkspaceOf } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

/** What is left to do before finds come in. */
function nextStep(hasBusiness: boolean, hasSearches: boolean): 'business' | 'search' | null {
  if (!hasBusiness) return 'business';
  return hasSearches ? null : 'search';
}

export const load: PageServerLoad = async event => {
  const { user } = signedIn(event);
  const admin = isAdmin(user.email, appServices().adminEmails);
  const query = findQuery.safeParse(Object.fromEntries(event.url.searchParams));
  if (!query.success) {
    event.locals.log.warn({ userId: user.id, fields: query.error.issues.map(issue => issue.path[0]) }, 'Finds not listed: the address asks for something the list does not have');
    httpError(event.locals, 400, 'This address asks for a list of finds that does not exist.');
  }
  const { db } = webDatabase();
  const { log } = event.locals;
  const workspace = await ownedWorkspaceOf(db, log, user.id);
  // Only the owner can fill in the profile, build searches and work on finds.
  if (!workspace) {
    if (await inWorkspace(db, user.id)) return { email: user.email, admin, hosted: false, inbox: null };
    log.error({ userId: user.id }, 'User belongs to no workspace');
    httpError(event.locals, 500, 'Your account has no workspace. Contact support with the reference on this page.');
  }
  const searches = await searchesOf(db, log, workspace.id);
  const toDo = nextStep((await businessOf(db, log, workspace.id)) !== null, searches.length > 0);
  const { finds, more, lower, lowBudget, neither } = await findsOf(db, log, workspace.id, query.data);
  return { email: user.email, admin, hosted: appServices().keys.mode === 'hosted', inbox: { workspace: workspace.name, toDo, searches: searches.map(({ id, name }) => ({ id, name })), query: query.data, finds: await guarded(db, log, workspace.id, finds), more, lower, lowBudget, neither, now: new Date() } };
};

const listForm = z.object({ find: z.uuid('Pick a find from the list.') });

/** Runs the button on the find its form names. */
async function press(event: RequestEvent, button: FindButton) {
  const form = await readForm(event.request, listForm);
  return form.ok ? changeFind(event, form.data.find, button, FIND_BUTTONS[button]) : form.failure;
}

export const actions: Actions = {
  save: event => press(event, 'save'),
  unsave: event => press(event, 'unsave'),
  hide: event => press(event, 'hide'),
  unhide: event => press(event, 'unhide')
};
