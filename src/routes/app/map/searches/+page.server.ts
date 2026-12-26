import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { MOST_BUSINESSES } from '#lib/map.js';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { missingKeys } from '#lib/server/claude-requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { limitForm, LIMITS } from '#lib/server/limits.js';
import { searchName } from '#lib/server/map/leads.js';
import { addMapSearch, creditsAtMost, deleteMapSearch, mapSearchesOf, mapSearchForm, runAgain, type MapContext, type NotBegun } from '#lib/server/map/searches.js';
import { PROVIDERS } from '#lib/server/providers/registry.js';
import { takesCredits } from '#lib/server/search-builder.js';
import { ownWorkspace, type OwnedWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'map searches');
  const { db } = webDatabase();
  const credits = takesCredits(appServices().keys, workspace);
  return {
    searches: await mapSearchesOf(db, event.locals.log, workspace.id),
    left: credits ? await creditBalance(db, workspace.id) : null,
    choices: MOST_BUSINESSES.map(most => ({ most, credits: credits ? creditsAtMost(most) : null }))
  };
};

const searchForm = z.object({ search: z.uuid('Pick a search from the list.') });
const GONE = 'That search is not there any more.';

const contextOf = (event: RequestEvent): MapContext => ({ db: webDatabase().db, logger: event.locals.log, keys: appServices().keys, clock: () => new Date() });

/** What the user is told when a run was not begun for want of a key or credits. */
function notBegun(why: NotBegun, workspace: OwnedWorkspace, values: Record<string, string> = {}, most?: number) {
  if (why === 'no-key') return formError(409, missingKeys(workspace, [PROVIDERS.googlemaps.name]), values);
  if (why === 'unreadable-key') return formError(409, `Your ${PROVIDERS.googlemaps.name} key does not work. Save it again in Provider keys.`, values);
  return formError(409, most === undefined ? 'You have too few credits left for this search.' : `This takes up to ${creditsAtMost(most)} credits, more than you have left.`, values);
}

/** Refuses a user who began too many runs this hour. */
const limited = (event: RequestEvent, values?: Record<string, string>) => limitForm(event, [[LIMITS.mapSearches, signedIn(event).user.id]], values);

export const actions: Actions = {
  add: async event => {
    const workspace = await ownWorkspace(event, 'map searches');
    const form = await readForm(event.request, mapSearchForm);
    if (!form.ok) return form.failure;
    const { kind, place, most } = form.data;
    const values = { kind, place, most: String(most) };
    const refused = await limited(event, values);
    if (refused) return refused;
    const added = await addMapSearch(contextOf(event), workspace.id, form.data);
    return typeof added === 'string' ? notBegun(added, workspace, values, most) : { began: searchName(form.data) };
  },
  run: async event => {
    const workspace = await ownWorkspace(event, 'map searches');
    const form = await readForm(event.request, searchForm);
    if (!form.ok) return form.failure;
    const refused = await limited(event);
    if (refused) return refused;
    const begun = await runAgain(contextOf(event), { workspaceId: workspace.id, searchId: form.data.search });
    if (typeof begun !== 'string') return { began: searchName(begun) };
    if (begun === 'missing') return formError(404, GONE);
    return begun === 'busy' ? formError(409, 'This search is still running.') : notBegun(begun, workspace);
  },
  delete: async event => {
    const workspace = await ownWorkspace(event, 'map searches');
    const form = await readForm(event.request, searchForm);
    if (!form.ok) return form.failure;
    if (!(await deleteMapSearch(contextOf(event), { workspaceId: workspace.id, searchId: form.data.search }))) return formError(404, GONE);
    return { deleted: true };
  }
};
