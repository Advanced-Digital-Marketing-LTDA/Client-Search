import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { LANGUAGE_OPTIONS } from '#lib/search/languages.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { languageField, ownedWorkspaceOf, setSearchLanguage } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

/** The workspace whose language the signed-in user may see and change: the one they own, or null for a member of another's. */
const workspaceOf = (event: Pick<RequestEvent, 'locals'>) => ownedWorkspaceOf(webDatabase().db, event.locals.log, signedIn(event).user.id);

export const load: PageServerLoad = async event => {
  const workspace = await workspaceOf(event);
  return { owner: workspace !== null, language: workspace === null ? null : workspace.searchLanguage, languages: LANGUAGE_OPTIONS };
};

export const actions: Actions = {
  save: async event => {
    const { log } = event.locals;
    const workspace = await workspaceOf(event);
    if (!workspace) {
      log.warn({ userId: signedIn(event).user.id }, 'Search language change refused: the user owns no workspace');
      return formError(403, 'Only the workspace’s owner can change its search language.');
    }
    const form = await readForm(event.request, z.object({ language: languageField }));
    if (!form.ok) {
      log.info({ workspaceId: workspace.id }, 'Search language not saved: it is not one of the list');
      return form.failure;
    }
    await setSearchLanguage(webDatabase().db, log, workspace.id, form.data.language);
    return { saved: true };
  }
};
