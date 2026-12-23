import { redirect, type RequestEvent } from '@sveltejs/kit';
import { ClaudeKeyRefused, ClaudeUnavailable } from './ai/claude.js';
import { appServices } from './app.js';
import { ASSISTANT_TIMEOUT_MS, draftFor } from './assistant.js';
import { signedIn } from './auth/requests.js';
import { webDatabase } from './db/web.js';
import { httpError } from './http-error.js';
import { LIMITS, refusal, waitMessage } from './limits.js';
import { UnreadableKey } from './providers/keys.js';
import { NoProviderKey, saveSearch, updateSearch } from './runner/searches.js';
import { builderError, builderFor, searchIn, takesCredits, valuesIn, withDraft, type BuilderFailure, type SearchValues } from './search-builder.js';
import { ownedWorkspaceOf, type OwnedWorkspace } from './workspaces.js';

type Event = Pick<RequestEvent, 'getClientAddress' | 'request' | 'locals' | 'setHeaders'>;

/** The workspace whose searches the signed-in user may see and change: their own. A member of another's is refused. */
export async function searchWorkspace(event: Pick<RequestEvent, 'locals'>): Promise<OwnedWorkspace> {
  const { user } = signedIn(event);
  const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
  if (workspace) return workspace;
  event.locals.log.warn({ userId: user.id }, 'Searches refused: the user owns no workspace');
  httpError(event.locals, 403, 'Only the workspace’s owner can see and change its searches.');
}

/** What the builder page shows; a 404 when the workspace has no search with this id. */
export async function loadBuilder(event: Pick<RequestEvent, 'locals'>, searchId: string | null) {
  const workspace = await searchWorkspace(event);
  const builder = await builderFor(webDatabase().db, event.locals.log, appServices().keys, workspace, searchId);
  if (!builder) httpError(event.locals, 404, 'Not Found');
  return { builder };
}

/** How a workspace gets a key it is missing: by saving it, or, where the app's keys run its plan, only by waiting for the app to have it. */
function missingKeys(workspace: OwnedWorkspace, names: readonly string[]): string {
  const named = names.join(' and ');
  const [be, key] = names.length === 1 ? ['is', 'key'] : ['are', 'keys'];
  return takesCredits(appServices().keys, workspace) ? `${named} ${be} not available yet.` : `Save your ${named} ${key} in Provider keys first.`;
}

/** Fills the builder's phrases and exclusions with ones Claude drafts from the offer, for the user to edit. Saves nothing. */
export async function draftAction(event: Event) {
  const { user } = signedIn(event);
  const workspace = await searchWorkspace(event);
  const values = valuesIn(await event.request.formData());
  const checked = searchIn(values);
  const offerError = checked.ok ? undefined : checked.failure.data.errors.offer;
  if (offerError !== undefined) return builderError(400, 'offer', offerError, values);
  const wait = await refusal(event, [[LIMITS.drafts, user.id]]);
  if (wait !== undefined) return builderError(429, 'draft', waitMessage(wait), values);
  const { keys, claude } = appServices();
  const context = { db: webDatabase().db, logger: event.locals.log, keys, claude, timeoutMs: ASSISTANT_TIMEOUT_MS, signal: event.request.signal, clock: () => new Date() };
  try {
    const draft = await draftFor(context, workspace.id, values.offer);
    if (draft === 'no-key') return builderError(409, 'draft', missingKeys(workspace, ['Claude']), values);
    if (draft === 'declined') return builderError(422, 'draft', 'Claude could not draft phrases for this offer. Reword it, or write the phrases yourself.', values);
    return { drafted: true, values: withDraft(values, draft) };
  } catch (err) {
    return draftFailure(err, workspace, values);
  }
}

/** What the user can do about a draft that failed, whose error `draftFor` has logged; any error they can do nothing about is thrown on. */
function draftFailure(err: unknown, workspace: OwnedWorkspace, values: SearchValues): BuilderFailure {
  if (err instanceof ClaudeUnavailable) return builderError(503, 'draft', 'Claude is busy or down. Try again in a minute, or write the phrases yourself.', values);
  const badKey = err instanceof ClaudeKeyRefused || err instanceof UnreadableKey;
  if (badKey && !takesCredits(appServices().keys, workspace)) return builderError(409, 'draft', 'Your Claude key does not work. Save it again in Provider keys.', values);
  throw err;
}

/** Saves the builder's search, new or in place of the one `searchId` names, and goes to the list of searches. */
export async function saveAction(event: Event, searchId: string | null) {
  const workspace = await searchWorkspace(event);
  const values = valuesIn(await event.request.formData());
  const read = searchIn(values);
  if (!read.ok) {
    event.locals.log.info({ workspaceId: workspace.id, searchId, fields: Object.keys(read.failure.data.errors) }, 'Search not saved: some fields are not valid');
    return read.failure;
  }
  const { keys } = appServices();
  const { db } = webDatabase();
  try {
    if (searchId === null) await saveSearch(db, event.locals.log, keys, workspace.id, read.search, new Date());
    else if (!(await updateSearch(db, event.locals.log, keys, workspace.id, searchId, read.search, new Date()))) httpError(event.locals, 404, 'Not Found');
  } catch (err) {
    // `saveSearch` has logged which providers have no key.
    if (err instanceof NoProviderKey) return builderError(409, 'form', missingKeys(workspace, err.providers), values);
    throw err;
  }
  redirect(303, '/app/searches');
}
