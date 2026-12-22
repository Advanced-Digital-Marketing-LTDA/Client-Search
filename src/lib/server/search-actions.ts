import { redirect, type RequestEvent } from '@sveltejs/kit';
import { ClaudeDeclined, ClaudeKeyRefused, ClaudeUnavailable } from './ai/claude.js';
import type { Tried } from './ai/draft.js';
import { appServices } from './app.js';
import { ASSISTANT_TIMEOUT_MS, draftFor } from './assistant.js';
import { signedIn } from './auth/requests.js';
import { webDatabase } from './db/web.js';
import { httpError } from './http-error.js';
import { LIMITS, refusal, waitMessage } from './limits.js';
import { previewSearch, PreviewTooLate } from './preview.js';
import { UnreadableKey } from './providers/keys.js';
import { NoProviderKey, saveSearch, updateSearch, type NewSearch } from './runner/searches.js';
import { builderError, builderFor, searchIn, takesCredits, valuesIn, withDraft, type BuilderFailure, type SearchValues } from './search-builder.js';
import { SearchStopped } from './search/run.js';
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

/** What Claude drafts from besides the offer: the phrases tried and the finds marked for them, or null when none are marked. Or the failure, when the fields it needs are not valid. */
function draftFrom(event: Event, values: SearchValues): { tried: Tried | null } | BuilderFailure {
  const checked = searchIn(values, event.locals.log);
  const marked = values.examples !== '[]';
  if (checked.ok) return { tried: marked ? { phrases: checked.search.phrases, examples: checked.search.examples } : null };
  const { errors, values: kept } = checked.failure.data;
  if (errors.offer !== undefined) return builderError(400, 'offer', errors.offer, kept);
  // The finds a preview brought say which phrases work, so a draft from them needs the search they were marked for.
  return marked ? checked.failure : { tried: null };
}

/** Fills the builder's phrases and exclusions with ones Claude drafts from the offer, for the user to edit. Saves nothing. */
export async function draftAction(event: Event) {
  const { user } = signedIn(event);
  const workspace = await searchWorkspace(event);
  const values = valuesIn(await event.request.formData());
  const from = draftFrom(event, values);
  if (!('tried' in from)) return from;
  const wait = await refusal(event, [[LIMITS.drafts, user.id]]);
  if (wait !== undefined) return builderError(429, 'draft', waitMessage(wait), values);
  const { keys, claude } = appServices();
  const context = { db: webDatabase().db, logger: event.locals.log, keys, claude, timeoutMs: ASSISTANT_TIMEOUT_MS, signal: event.request.signal, clock: () => new Date() };
  try {
    const draft = await draftFor(context, workspace.id, values.offer, from.tried);
    if (draft === 'no-key') return builderError(409, 'draft', missingKeys(workspace, ['Claude']), values);
    if (draft === 'declined') return builderError(422, 'draft', 'Claude could not draft phrases for this offer. Reword it or your business profile, or write the phrases yourself.', values);
    return { drafted: true, values: withDraft(values, draft) };
  } catch (err) {
    return claudeFailure(err, workspace, values, { field: 'draft', whenDown: 'Try again in a minute, or write the phrases yourself.' });
  }
}

/** What the user can do about a failed ask of Claude, whose error has been logged; any error they can do nothing about is thrown on. */
function claudeFailure(err: unknown, workspace: OwnedWorkspace, values: SearchValues, { field, whenDown }: { field: string; whenDown: string }): BuilderFailure {
  if (err instanceof ClaudeUnavailable) return builderError(503, field, `Claude is busy or down. ${whenDown}`, values);
  const badKey = err instanceof ClaudeKeyRefused || err instanceof UnreadableKey;
  if (badKey && !takesCredits(appServices().keys, workspace)) return builderError(409, field, 'Your Claude key does not work. Save it again in Provider keys.', values);
  throw err;
}

/** The search the form describes and what was typed, or the failure that names each bad field, logged. */
function readSearch(event: Event, workspace: OwnedWorkspace, form: FormData, what: { action: string; searchId: string | null }) {
  const values = valuesIn(form);
  const read = searchIn(values, event.locals.log);
  if (read.ok) return { ok: true as const, values, search: read.search };
  event.locals.log.info({ workspaceId: workspace.id, ...what, fields: Object.keys(read.failure.data.errors) }, 'Search refused: some fields are not valid');
  return read;
}

/** What the user can do about an engine that failed. */
function afterStop(err: SearchStopped, workspace: OwnedWorkspace): string {
  if (takesCredits(appServices().keys, workspace)) return 'Try again in a minute. A preview that fails does not use up your free one.';
  return err.keyRefused ? `Check your ${err.provider} key in Provider keys, or try again in a minute.` : 'Try again in a minute.';
}

/** What the user can do about a preview that failed, whose error has been logged; any error they can do nothing about is thrown on. */
function previewFailure(err: unknown, workspace: OwnedWorkspace, values: SearchValues): BuilderFailure {
  if (err instanceof NoProviderKey) return builderError(409, 'preview', missingKeys(workspace, err.providers), values);
  if (err instanceof ClaudeDeclined) return builderError(422, 'preview', 'Claude could not score what this search found. Reword the offer, or try other phrases.', values);
  if (err instanceof PreviewTooLate) return builderError(503, 'preview', 'The preview took too long. Try fewer phrases or search engines.', values);
  if (err instanceof SearchStopped) return builderError(503, 'preview', `${err.provider} could not run the search. ${afterStop(err, workspace)}`, values);
  return claudeFailure(err, workspace, values, { field: 'preview', whenDown: 'Try the preview again in a minute.' });
}

/** Runs the search once, as it is filled in, and shows what it finds. Saves nothing. */
export async function previewAction(event: Event) {
  const { user } = signedIn(event);
  const workspace = await searchWorkspace(event);
  const read = readSearch(event, workspace, await event.request.formData(), { action: 'preview', searchId: null });
  if (!read.ok) return read.failure;
  const { values } = read;
  const wait = await refusal(event, [[LIMITS.previews, user.id]]);
  if (wait !== undefined) return builderError(429, 'preview', waitMessage(wait), values);
  const { keys, claude, search, previewTimeoutMs } = appServices();
  const context = { db: webDatabase().db, logger: event.locals.log, keys, claude, search, timeoutMs: previewTimeoutMs, signal: event.request.signal, now: new Date() };
  try {
    const preview = await previewSearch(context, workspace.id, read.search);
    if (preview === 'used') return builderError(409, 'preview', 'Your workspace has had its free preview. Save the search to run it.', values);
    return { preview, values };
  } catch (err) {
    return previewFailure(err, workspace, values);
  }
}

/** Stores a search as a new one, or in place of the one `searchId` names; a 404 when the workspace has no such search. */
async function store(event: Event, workspaceId: string, searchId: string | null, search: NewSearch): Promise<void> {
  const { keys } = appServices();
  const { db } = webDatabase();
  if (searchId === null) await saveSearch(db, event.locals.log, keys, workspaceId, search, new Date());
  else if (!(await updateSearch(db, event.locals.log, keys, workspaceId, searchId, search, new Date()))) httpError(event.locals, 404, 'Not Found');
}

/** Saves the builder's search, new or in place of the one `searchId` names, and goes to the list of searches. */
export async function saveAction(event: Event, searchId: string | null) {
  const workspace = await searchWorkspace(event);
  const read = readSearch(event, workspace, await event.request.formData(), { action: 'save', searchId });
  if (!read.ok) return read.failure;
  try {
    await store(event, workspace.id, searchId, read.search);
  } catch (err) {
    // `saveSearch` has logged which providers have no key.
    if (err instanceof NoProviderKey) return builderError(409, 'form', missingKeys(workspace, err.providers), read.values);
    throw err;
  }
  redirect(303, '/app/searches');
}
