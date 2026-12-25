import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { EFFORTS, modelName, MODELS, modelsOf, saveModels, type Effort, type ModelId } from '#lib/server/ai/models.js';
import { takesModel } from '#lib/server/ai/try-model.js';
import { appServices } from '#lib/server/app.js';
import { claudeOf, inTime } from '#lib/server/assistant.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { assistantContext, claudeProblem, missingKeys } from '#lib/server/claude-requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { fieldError, formError, readForm } from '#lib/server/forms.js';
import { providerKeyStatus, removeProviderKey, saveProviderKey } from '#lib/server/providers/keys.js';
import { CREDENTIAL_PATTERN, keySourceFor, PROVIDER_IDS, PROVIDERS, type ProviderId } from '#lib/server/providers/registry.js';
import { ownedWorkspaceOf, type OwnedWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

/** Whose keys the workspace runs on: a hosted plan's are the app's, the lifetime plan's and a self-hosted server's its own. */
type Plan = 'hosted' | 'lifetime' | 'self-hosted';

function planOf(workspace: OwnedWorkspace): Plan {
  if (appServices().keys.mode === 'self-hosted') return 'self-hosted';
  return workspace.lifetime ? 'lifetime' : 'hosted';
}

/** Whose key Claude runs on for the workspace. */
const claudeSourceOf = (workspace: OwnedWorkspace) => keySourceFor(appServices().keys.mode, workspace.lifetime, 'anthropic');

export const load: PageServerLoad = async event => {
  const { user } = signedIn(event);
  const { db } = webDatabase();
  const workspace = await ownedWorkspaceOf(db, event.locals.log, user.id);
  const plan = workspace && planOf(workspace);
  const status = workspace ? await providerKeyStatus(db, event.locals.log, appServices().keys, workspace.id) : [];
  // On the app's own key there is nothing to pick.
  const ownClaude = workspace !== null && claudeSourceOf(workspace) === 'workspace';
  event.locals.log.debug({ userId: user.id, plan }, 'Provider keys shown');
  return {
    plan,
    claude: ownClaude ? { ...(await modelsOf(db, event.locals.log, workspace.id, 'workspace')), modelNames: MODELS, effortNames: EFFORTS } : null,
    providers: status.map(row => ({
      id: row.provider,
      name: PROVIDERS[row.provider].name,
      unlocks: PROVIDERS[row.provider].unlocks,
      fields: PROVIDERS[row.provider].fields.map(field => ({ id: field.id, label: field.label })),
      source: row.source,
      on: row.on,
      unreadable: row.unreadable,
      savedAt: row.savedAt?.toISOString() ?? null
    }))
  };
};

const providerForm = z.object({ provider: z.enum(PROVIDER_IDS, 'Choose a provider.') });

/** The provider's fields as typed in the form, each trimmed. */
function credentialsForm(provider: ProviderId) {
  const { name, fields } = PROVIDERS[provider];
  return z.object(Object.fromEntries(fields.map(field => [field.id, z.string().trim().regex(CREDENTIAL_PATTERN, `Enter the ${field.label} with no spaces, as ${name} shows it.`)])));
}

const model = z.enum(Object.keys(MODELS) as ModelId[], 'Pick a model from the list.');
const effort = z.enum(Object.keys(EFFORTS) as Effort[], 'Pick an effort from the list.');
const modelsForm = z.object({ readingModel: model, readingEffort: effort, writingModel: model, writingEffort: effort });

type Event = Parameters<Actions[string]>[0];

/** Logs why a change was refused, with who asked and never a value typed, and returns the failure to show. */
function refused<T>(event: Event, reason: string, context: Record<string, unknown>, failure: T): T {
  event.locals.log.warn({ userId: signedIn(event).user.id, reason, ...context }, 'Provider key change refused');
  return failure;
}

/**
 * The provider a form names and the workspace whose key it changes: always the user's own, never one the form names.
 * Refuses a member who owns no workspace.
 */
async function target(event: Event) {
  const { user } = signedIn(event);
  const chosen = await readForm(event.request.clone(), providerForm);
  if (!chosen.ok) return { ok: false as const, failure: refused(event, 'no such provider', {}, chosen.failure) };
  const { provider } = chosen.data;
  const values = { provider };
  const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
  if (!workspace) return { ok: false as const, failure: refused(event, 'not the owner of a workspace', { provider }, formError(403, 'Only the workspace’s owner can change its provider keys.', values)) };
  return { ok: true as const, provider, workspace, values };
}

/** The picks to try, each with the field it was made in; the same pick for both kinds of work is one. */
function picksOf({ readingModel, readingEffort, writingModel, writingEffort }: z.infer<typeof modelsForm>) {
  const reading = { field: 'readingModel', model: readingModel, effort: readingEffort } as const;
  const writing = { field: 'writingModel', model: writingModel, effort: writingEffort } as const;
  const same = readingModel === writingModel && readingEffort === writingEffort;
  return same ? [reading] : [writing, reading];
}

/** Tries each model picked, at its effort, on the workspace's key, and returns the failure to show for the first it does not take, or null. */
async function tryPicked(event: Event, workspace: OwnedWorkspace, picked: z.infer<typeof modelsForm>) {
  const context = { workspaceId: workspace.id };
  const asking = assistantContext(event);
  try {
    const claude = await claudeOf(asking, workspace.id);
    if (claude === null) return refused(event, 'no Claude key', context, formError(409, missingKeys(workspace, ['Claude']), picked));
    const { client } = claude.reading;
    for (const { field, model, effort } of picksOf(picked)) {
      if (await inTime(asking, signal => takesModel({ client, model, effort }, event.locals.log, signal))) continue;
      return refused(event, 'the key does not take the model', { ...context, model, effort }, fieldError(400, field, `${modelName(model)} did not answer on your Claude key. Pick another model.`, picked));
    }
    return null;
  } catch (err) {
    const { status, message } = claudeProblem(event.locals.log, err, workspace, 'Try again in a minute.');
    return refused(event, 'the models could not be tried', { ...context, err }, formError(status, message, picked));
  }
}

export const actions: Actions = {
  save: async event => {
    const chosen = await target(event);
    if (!chosen.ok) return chosen.failure;
    const { provider, workspace, values } = chosen;
    const context = { workspaceId: workspace.id, provider };
    if (keySourceFor(appServices().keys.mode, workspace.lifetime, provider) === 'app') return refused(event, 'the plan runs on the app’s key', context, formError(409, `${PROVIDERS[provider].name} runs on ClientSearch’s own key on your plan, so there is no key to save.`, values));
    const form = await readForm(event.request, credentialsForm(provider));
    // Every field is secret, so only the provider goes back.
    if (!form.ok) return refused(event, 'values do not fit the provider', { ...context, fields: Object.keys(form.failure.data.errors) }, fail(400, { errors: form.failure.data.errors, values }));
    await saveProviderKey(webDatabase().db, event.locals.log, appServices().keys.sealKey, workspace.id, provider, form.data, new Date());
    return { saved: provider };
  },
  remove: async event => {
    const chosen = await target(event);
    if (!chosen.ok) return chosen.failure;
    const { provider, workspace, values } = chosen;
    if (!(await removeProviderKey(webDatabase().db, event.locals.log, workspace.id, provider))) return refused(event, 'no key saved', { workspaceId: workspace.id, provider }, formError(404, `No ${PROVIDERS[provider].name} key is saved.`, values));
    return { removed: provider };
  },
  models: async event => {
    const { user } = signedIn(event);
    const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
    if (!workspace) return refused(event, 'not the owner of a workspace', {}, formError(403, 'Only the workspace’s owner can pick its models.'));
    const context = { workspaceId: workspace.id };
    if (claudeSourceOf(workspace) === 'app') return refused(event, 'the plan runs on the app’s key', context, formError(409, 'Claude runs on ClientSearch’s own key on your plan, so there is no model to pick.'));
    const form = await readForm(event.request, modelsForm);
    if (!form.ok) return refused(event, 'no such model or effort', { ...context, fields: Object.keys(form.failure.data.errors) }, form.failure);
    const failure = await tryPicked(event, workspace, form.data);
    if (failure) return failure;
    const { readingModel, readingEffort, writingModel, writingEffort } = form.data;
    await saveModels(webDatabase().db, event.locals.log, workspace.id, { reading: { model: readingModel, effort: readingEffort }, writing: { model: writingModel, effort: writingEffort } });
    return { models: true };
  }
};
