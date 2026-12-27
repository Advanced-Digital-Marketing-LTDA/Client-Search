import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { phrasesIn } from '../search/phrases.js';
import { ClaudeDeclined } from './ai/claude.js';
import type { Tried } from './ai/draft.js';
import { appServices } from './app.js';
import { draftFor, painPointsFor, type AssistantContext, type Undrafted } from './assistant.js';
import { signedIn } from './auth/requests.js';
import { assistantContext, claudeProblem, missingKeys, stoppedMessage } from './claude-requests.js';
import { webDatabase } from './db/web.js';
import { httpError } from './http-error.js';
import { LIMITS, refusal, waitMessage } from './limits.js';
import { previewSearch, PreviewTooLate } from './preview.js';
import { NoProviderKey, NoSuchClient, saveSearch, updateSearch, type NewSearch } from './runner/searches.js';
import { builderError, builderFor, minimumsIn, searchIn, valuesIn, withDraft, withPainPoints, type BuilderFailure, type SearchValues } from './search-builder.js';
import { SearchStopped } from './search/run.js';
import { ownWorkspace, type OwnedWorkspace } from './workspaces.js';

type Event = Pick<RequestEvent, 'getClientAddress' | 'request' | 'locals' | 'setHeaders'>;

/** The workspace whose searches the signed-in user may see and change. */
export const searchWorkspace = (event: Pick<RequestEvent, 'locals'>) => ownWorkspace(event, 'searches');

/** What the builder page shows; a 404 when the workspace has no search with this id, or no client a new one is to be for. */
export async function loadBuilder(event: Pick<RequestEvent, 'locals'>, searchId: string | null, forClient: string | null = null) {
  const workspace = await searchWorkspace(event);
  const builder = await builderFor(webDatabase().db, event.locals.log, appServices().keys, workspace, searchId, forClient);
  if (!builder) httpError(event.locals, 404, 'Not Found');
  return { builder };
}

/** The failure that names the bad ones among the fields a draft is made from, or null when they are all valid. */
function unfit({ errors, values }: BuilderFailure['data'], fields: readonly string[]): BuilderFailure | null {
  const bad = Object.entries(errors).filter(([field]) => fields.includes(field));
  return bad.length > 0 ? fail(400, { errors: Object.fromEntries(bad), values }) : null;
}

/** Logs a draft refused for its fields, and returns the failure that names them. */
function draftRefused(event: Event, workspace: OwnedWorkspace, failure: BuilderFailure): BuilderFailure {
  event.locals.log.info({ workspaceId: workspace.id, fields: Object.keys(failure.data.errors) }, 'Draft refused: some fields are not valid');
  return failure;
}

/** What Claude drafts phrases from besides the offer: the phrases tried and the finds marked for them, or null when none are marked. Or the failure, when the fields it needs are not valid. */
function draftFrom(event: Event, values: SearchValues): { tried: Tried | null } | BuilderFailure {
  const checked = searchIn(values, event.locals.log);
  const marked = values.examples !== '[]';
  if (checked.ok) return { tried: marked ? { phrases: checked.search.phrases, examples: checked.search.examples } : null };
  // The finds a preview brought say which phrases work, so a draft from them needs the search they were marked for.
  return unfit(checked.failure.data, ['language', 'sells', 'offer', 'audience', 'painPoints', 'charges', 'minBudgets']) ?? (marked ? checked.failure : { tried: null });
}

/** One thing Claude drafts for the builder: the field its errors show at, what it is called, how it is asked for and how it fills the form. */
interface Drafting<D> {
  field: 'draft' | 'draftPainPoints';
  what: 'phrases' | 'pain points';
  ask: (context: AssistantContext, workspaceId: string) => Promise<D | Undrafted>;
  fill: (draft: D) => SearchValues;
}

/** Asks Claude for a draft and fills the form with it, or says what the user can do when there is none. */
async function draftInto<D>(event: Event, workspace: OwnedWorkspace, values: SearchValues, { field, what, ask, fill }: Drafting<D>) {
  const wait = await refusal(event, [[LIMITS.drafts, signedIn(event).user.id]]);
  if (wait !== undefined) return builderError(429, field, waitMessage(wait), values);
  try {
    const draft = await ask(assistantContext(event), workspace.id);
    if (draft === 'no-key') return builderError(409, field, missingKeys(workspace, ['Claude']), values);
    if (draft === 'declined') return builderError(422, field, `Claude could not draft ${what} for this offer. Reword it or your business profile, or write the ${what} yourself.`, values);
    if (draft === 'unusable') return builderError(503, field, `Claude’s draft could not be used. Try again, or write the ${what} yourself.`, values);
    return { drafted: what, values: fill(draft) };
  } catch (err) {
    return claudeFailure(event, err, workspace, values, { field, whenDown: `Try again in a minute, or write the ${what} yourself.` });
  }
}

/** Fills the builder's phrases and exclusions with ones Claude drafts from all that the first step says, in the search's language, for the user to edit. Saves nothing. */
export async function draftAction(event: Event) {
  const workspace = await searchWorkspace(event);
  const values = valuesIn(await event.request.formData());
  const from = draftFrom(event, values);
  if (!('tried' in from)) return draftRefused(event, workspace, from);
  const { language, sells, offer, audience, charges } = values;
  return draftInto(event, workspace, values, {
    field: 'draft',
    what: 'phrases',
    ask: (context, workspaceId) => draftFor(context, workspaceId, { language, sells, offer, audience, painPoints: phrasesIn(values.painPoints), charges, minBudgets: minimumsIn(values) }, from.tried),
    fill: draft => withDraft(values, draft)
  });
}

/** Fills the builder's pain points with ones Claude drafts from the offer and its audience, for the user to edit. Saves nothing. */
export async function painPointsAction(event: Event) {
  const workspace = await searchWorkspace(event);
  const values = valuesIn(await event.request.formData());
  const checked = searchIn(values, event.locals.log);
  const refused = checked.ok ? null : unfit(checked.failure.data, ['sells', 'offer', 'audience', 'examples']);
  if (refused !== null) return draftRefused(event, workspace, refused);
  const { sells, offer, audience } = values;
  return draftInto(event, workspace, values, {
    field: 'draftPainPoints',
    what: 'pain points',
    ask: (context, workspaceId) => painPointsFor(context, workspaceId, { sells, offer, audience }),
    fill: painPoints => withPainPoints(values, painPoints)
  });
}

/** The builder's failure for a failed ask of Claude the user can do something about; any other error is thrown on. */
function claudeFailure(event: Event, err: unknown, workspace: OwnedWorkspace, values: SearchValues, { field, whenDown }: { field: string; whenDown: string }): BuilderFailure {
  const { status, message } = claudeProblem(event.locals.log, err, workspace, whenDown);
  return builderError(status, field, message, values);
}

/** The search the form describes and what was typed, or the failure that names each bad field, logged. */
function readSearch(event: Event, workspace: OwnedWorkspace, form: FormData, what: { action: string; searchId: string | null }) {
  const values = valuesIn(form);
  const read = searchIn(values, event.locals.log);
  if (read.ok) return { ok: true as const, values, search: read.search };
  event.locals.log.info({ workspaceId: workspace.id, ...what, fields: Object.keys(read.failure.data.errors) }, 'Search refused: some fields are not valid');
  return read;
}

/** What the user can do about a preview that failed, whose error has been logged; any error they can do nothing about is thrown on. */
function previewFailure(event: Event, err: unknown, workspace: OwnedWorkspace, values: SearchValues): BuilderFailure {
  if (err instanceof NoProviderKey) return builderError(409, 'preview', missingKeys(workspace, err.providers), values);
  if (err instanceof ClaudeDeclined) return builderError(422, 'preview', 'Claude could not score what this search found. Reword the offer, or try other phrases.', values);
  if (err instanceof PreviewTooLate) return builderError(503, 'preview', 'The preview took too long. Try fewer phrases, platforms or search engines.', values);
  if (err instanceof SearchStopped) return builderError(503, 'preview', stoppedMessage(err, workspace, 'A preview that fails does not use up your free one.'), values);
  return claudeFailure(event, err, workspace, values, { field: 'preview', whenDown: 'Try the preview again in a minute.' });
}

/** Runs the search once, as it is filled in, and shows what it finds. Saves nothing. */
export async function previewAction(event: Event) {
  const { user } = signedIn(event);
  const workspace = await searchWorkspace(event);
  const read = readSearch(event, workspace, await event.request.formData(), { action: 'preview', searchId: null });
  if (!read.ok) return read.failure;
  const { values } = read;
  if (read.search.routes.length === 0) {
    event.locals.log.info({ workspaceId: workspace.id }, 'Preview refused: the search has the free platforms alone');
    return builderError(400, 'preview', 'A preview shows what your search engines find. Pick a platform and a search engine to see one.', values);
  }
  const wait = await refusal(event, [[LIMITS.previews, user.id]]);
  if (wait !== undefined) return builderError(429, 'preview', waitMessage(wait), values);
  const { keys, claude, search, previewTimeoutMs } = appServices();
  const context = { db: webDatabase().db, logger: event.locals.log, keys, claude, search, timeoutMs: previewTimeoutMs, signal: event.request.signal, now: new Date() };
  try {
    const preview = await previewSearch(context, workspace.id, read.search);
    if (preview === 'used') return builderError(409, 'preview', 'Your workspace has had its free preview. Save the search to run it.', values);
    return { preview, values };
  } catch (err) {
    return previewFailure(event, err, workspace, values);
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
    // It has logged this too: the client was deleted while the form was open.
    if (err instanceof NoSuchClient) return builderError(409, 'client', 'That client is not there any more. Pick another, or none.', read.values);
    throw err;
  }
  redirect(303, '/app/searches');
}
