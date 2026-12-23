import type { RequestEvent } from '@sveltejs/kit';
import { communitiesOf, ratioForm, setRatio, setStealth } from '#lib/server/communities.js';
import { MOST_ORDINARY } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'communities');
  return { stealth: workspace.stealth, communities: await communitiesOf(webDatabase().db, event.locals.log, workspace.id), mostOrdinary: MOST_ORDINARY, now: new Date() };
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
    const { community, ratio } = form.data;
    if (await setRatio(webDatabase().db, event.locals.log, { workspaceId: workspace.id, communityId: community, ratio })) return { changed: community };
    event.locals.log.warn({ workspaceId: workspace.id, communityId: community }, 'Ratio not changed: the workspace has no such community');
    return formError(404, 'That community is not there any more.');
  }
};
