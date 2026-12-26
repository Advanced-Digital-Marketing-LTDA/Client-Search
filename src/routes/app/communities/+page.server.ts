import type { RequestEvent } from '@sveltejs/kit';
import { platformsOf, ratioForm, setRatio, setStealth } from '#lib/server/communities.js';
import { MOST_ORDINARY } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'communities');
  return { stealth: workspace.stealth, platforms: await platformsOf(webDatabase().db, event.locals.log, workspace.id), mostOrdinary: MOST_ORDINARY, now: new Date() };
};

/** Turns stealth mode of the signed-in user's own workspace on or off. */
const switchStealth = (on: boolean) => async (event: Pick<RequestEvent, 'locals'>) => {
  const workspace = await ownWorkspace(event, 'communities');
  await setStealth({ db: webDatabase().db, logger: event.locals.log, now: new Date() }, workspace.id, on);
  return { stealth: on };
};

export const actions: Actions = {
  on: switchStealth(true),
  off: switchStealth(false),
  ratio: async event => {
    const workspace = await ownWorkspace(event, 'communities');
    const form = await readForm(event.request, ratioForm);
    if (!form.ok) return form.failure;
    const { platform, ratio } = form.data;
    if (await setRatio(webDatabase().db, event.locals.log, { workspaceId: workspace.id, platform, ratio })) return { changed: platform };
    event.locals.log.warn({ workspaceId: workspace.id, platform }, 'Ratio not changed: the workspace has no community on that platform');
    return formError(404, 'You have no communities on that platform any more.');
  }
};
