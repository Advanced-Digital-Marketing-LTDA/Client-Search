import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import type { SearchSource } from '../../map.js';
import { appServices } from '../app.js';
import { signedIn } from '../auth/requests.js';
import { missingKeys, unreadableKeys } from '../claude-requests.js';
import { webDatabase } from '../db/web.js';
import { formError, readForm } from '../forms.js';
import { httpError } from '../http-error.js';
import { limitForm, LIMITS } from '../limits.js';
import { providerKeyStatus } from '../providers/keys.js';
import { PROVIDERS, type ProviderId } from '../providers/registry.js';
import { ownWorkspace, type OwnedWorkspace } from '../workspaces.js';
import { markForm, markLead, searchName } from './leads.js';
import { deleteMapSearch, mapSearchesOf, RUN_KINDS, runAgain, type MapContext, type NotBegun } from './searches.js';

/** What the pages of each source call its searches. */
const WHAT = { google: 'map searches', instagram: 'Instagram searches' } as const satisfies Record<SearchSource, string>;
/** The workspace whose searches on a source, and what they found, the signed-in user may see and change. */
export const searchesOwner = (event: Pick<RequestEvent, 'locals'>, source: SearchSource): Promise<OwnedWorkspace> => ownWorkspace(event, WHAT[source]);

export const contextOf = (event: Pick<RequestEvent, 'locals'>): MapContext => ({ db: webDatabase().db, logger: event.locals.log, keys: appServices().keys, clock: () => new Date() });

/** Refuses a user who began too many runs this hour. */
export const limited = (event: RequestEvent, values?: Record<string, string>) => limitForm(event, [[LIMITS.mapSearches, signedIn(event).user.id]], values);

/** What the user is told when a run was not begun for want of a key or credits; `most` is the credits it may take, when they picked that just now. */
export async function notBegun(event: RequestEvent, { workspace, providers, why }: { workspace: OwnedWorkspace; providers: readonly ProviderId[]; why: NotBegun }, { values = {}, most }: { values?: Record<string, string>; most?: number } = {}) {
  if (why === 'no-credits') return formError(409, most === undefined ? 'You have too few credits left for this search.' : `This takes up to ${most} ${most === 1 ? 'credit' : 'credits'}, more than you have left.`, values);
  const { db, logger, keys } = contextOf(event);
  const needed: ReadonlySet<ProviderId> = new Set(providers);
  const unreadable = why === 'unreadable-key';
  const names = (await providerKeyStatus(db, logger, keys, workspace.id)).filter(status => needed.has(status.provider) && !status.on && status.unreadable === unreadable).map(({ provider }) => PROVIDERS[provider].name);
  return formError(409, unreadable ? unreadableKeys(names) : missingKeys(workspace, names), values);
}

/** What a list's page shows, once its address was read by `shape`: the searches it can be narrowed to, and what `list` gives. */
export async function loadList<Shape extends z.ZodType, List>(event: RequestEvent, source: SearchSource, shape: Shape, list: (context: MapContext, workspaceId: string, query: z.output<Shape>) => Promise<List>) {
  const { id: workspaceId } = await searchesOwner(event, source);
  const context = contextOf(event);
  const { db, logger } = context;
  const query = shape.safeParse(Object.fromEntries(event.url.searchParams));
  if (!query.success) {
    logger.warn({ workspaceId, source, fields: query.error.issues.map(issue => issue.path[0]) }, 'Businesses not listed: the address asks for something the list does not have');
    return httpError(event.locals, 400, 'This address asks for a list of businesses that does not exist.');
  }
  const searches = (await mapSearchesOf(db, logger, workspaceId, source)).map(search => ({ id: search.id, name: searchName(search) }));
  return { query: query.data, searches, ...(await list(context, workspaceId, query.data)) };
}

/** Marks where the workspace stands with a business on its list. */
export const markAction = (source: SearchSource) => async (event: RequestEvent) => {
  const { id: workspaceId } = await searchesOwner(event, source);
  const form = await readForm(event.request, markForm);
  if (!form.ok) return form.failure;
  const { business: businessId, status } = form.data;
  if (!(await markLead(webDatabase().db, event.locals.log, { workspaceId, businessId }, status))) return formError(404, 'That business is not on your list any more.');
  return { marked: status };
};

/** What the buttons of a saved search must send. */
export const searchForm = z.object({ search: z.uuid('Pick a search from the list.') });
export const GONE = 'That search is not there any more.';

/** Begins another run of a saved search. */
export const runAction = (source: SearchSource) => async (event: RequestEvent) => {
  const workspace = await searchesOwner(event, source);
  const form = await readForm(event.request, searchForm);
  if (!form.ok) return form.failure;
  const refused = await limited(event);
  if (refused) return refused;
  const begun = await runAgain(contextOf(event), { workspaceId: workspace.id, source, searchId: form.data.search });
  if (typeof begun !== 'string') return { began: searchName(begun) };
  if (begun === 'missing') return formError(404, GONE);
  return begun === 'busy' ? formError(409, 'This search is still running.') : notBegun(event, { workspace, providers: RUN_KINDS[source].providers, why: begun });
};

/** Deletes a saved search. */
export const deleteAction = (source: SearchSource) => async (event: RequestEvent) => {
  const workspace = await searchesOwner(event, source);
  const form = await readForm(event.request, searchForm);
  if (!form.ok) return form.failure;
  if (!(await deleteMapSearch(contextOf(event), { workspaceId: workspace.id, source, searchId: form.data.search }))) return formError(404, GONE);
  return { deleted: true };
};
