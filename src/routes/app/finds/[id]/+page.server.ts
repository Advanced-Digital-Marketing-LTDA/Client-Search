import { appServices } from '#lib/server/app.js';
import { REPLY_CREDITS } from '#lib/server/assistant.js';
import { businessOf } from '#lib/server/business.js';
import { clientsOf } from '#lib/server/clients.js';
import { guarded } from '#lib/server/communities.js';
import { single } from '#lib/server/db/rows.js';
import { webDatabase } from '#lib/server/db/web.js';
import { changeFind, doneAction, FIND_BUTTONS, rateAction, replyAction, undoAction } from '#lib/server/find-actions.js';
import { findForm, markFind, openFind } from '#lib/server/finds.js';
import { readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { pathId } from '#lib/server/path-id.js';
import { takesCredits } from '#lib/server/search-builder.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'finds');
  const now = new Date();
  const { db } = webDatabase();
  const opened = await openFind(db, event.locals.log, workspace.id, pathId(event), now);
  if (!opened) httpError(event.locals, 404, 'Not Found');
  const find = single(await guarded(db, event.locals.log, workspace.id, [opened]));
  const lock = find.url === null ? find.place : null;
  const clients = (await clientsOf(db, event.locals.log, workspace.id)).map(({ id, name }) => ({ id, name }));
  const business = await businessOf(db, event.locals.log, workspace.id);
  return { find: lock ? { ...find, reply: null } : find, lock, clients, now, pastWork: business?.portfolio ?? null, replyCredits: takesCredits(appServices().keys, workspace) ? REPLY_CREDITS : 0 };
};

export const actions: Actions = {
  save: event => changeFind(event, pathId(event), 'save', FIND_BUTTONS.save),
  unsave: event => changeFind(event, pathId(event), 'unsave', FIND_BUTTONS.unsave),
  relevant: event => rateAction(event, pathId(event), true),
  irrelevant: event => rateAction(event, pathId(event), false),
  done: event => doneAction(event, pathId(event)),
  undo: event => undoAction(event, pathId(event)),
  reply: event => replyAction(event, pathId(event)),
  mark: async event => {
    const form = await readForm(event.request, findForm);
    if (!form.ok) return form.failure;
    const { status, notes, value } = form.data;
    return changeFind(event, pathId(event), 'mark', (db, logger, workspaceId, findId, now) => markFind(db, logger, workspaceId, findId, { status, notes, valueWonCents: value }, now));
  }
};
