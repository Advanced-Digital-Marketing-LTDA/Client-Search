import { webDatabase } from '#lib/server/db/web.js';
import { changeFind, FIND_BUTTONS } from '#lib/server/find-actions.js';
import { findForm, markFind, openFind } from '#lib/server/finds.js';
import { readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { pathId } from '#lib/server/path-id.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'finds');
  const now = new Date();
  const find = await openFind(webDatabase().db, event.locals.log, workspace.id, pathId(event), now);
  if (!find) httpError(event.locals, 404, 'Not Found');
  return { find, now };
};

export const actions: Actions = {
  save: event => changeFind(event, pathId(event), 'save', FIND_BUTTONS.save),
  unsave: event => changeFind(event, pathId(event), 'unsave', FIND_BUTTONS.unsave),
  mark: async event => {
    const form = await readForm(event.request, findForm);
    if (!form.ok) return form.failure;
    const { status, notes, value } = form.data;
    return changeFind(event, pathId(event), 'mark', (db, logger, workspaceId, findId, now) => markFind(db, logger, workspaceId, findId, { status, notes, valueWonCents: value }, now));
  }
};
