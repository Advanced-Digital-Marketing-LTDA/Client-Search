import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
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

export const load: PageServerLoad = async event => {
  const { user } = signedIn(event);
  const { db } = webDatabase();
  const workspace = await ownedWorkspaceOf(db, event.locals.log, user.id);
  const plan = workspace && planOf(workspace);
  const status = workspace ? await providerKeyStatus(db, event.locals.log, appServices().keys, workspace.id) : [];
  event.locals.log.debug({ userId: user.id, plan }, 'Provider keys shown');
  return {
    plan,
    providers: status.map(row => ({
      id: row.provider,
      name: PROVIDERS[row.provider].name,
      unlocks: PROVIDERS[row.provider].unlocks,
      fields: PROVIDERS[row.provider].fields.map(field => ({ id: field.id, label: field.label })),
      source: row.source,
      on: row.on,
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

type Event = Parameters<Actions[string]>[0];

/**
 * The provider a form names and the workspace whose key it changes: always the user's own, never one the form names.
 * Refuses a member who owns no workspace.
 */
async function target(event: Event) {
  const { user } = signedIn(event);
  const chosen = await readForm(event.request.clone(), providerForm);
  if (!chosen.ok) return chosen;
  const { provider } = chosen.data;
  const values = { provider };
  const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
  if (!workspace) return { ok: false as const, failure: formError(403, 'Only the workspace’s owner can change its provider keys.', values) };
  return { ok: true as const, provider, workspace, values };
}

export const actions: Actions = {
  save: async event => {
    const chosen = await target(event);
    if (!chosen.ok) return chosen.failure;
    const { provider, workspace, values } = chosen;
    if (keySourceFor(appServices().keys.mode, workspace.lifetime, provider) === 'app') return formError(409, `${PROVIDERS[provider].name} runs on ClientSearch’s own key on your plan, so there is no key to save.`, values);
    const form = await readForm(event.request, credentialsForm(provider));
    // Every field is secret, so only the provider goes back.
    if (!form.ok) return fail(400, { errors: form.failure.data.errors, values });
    await saveProviderKey(webDatabase().db, event.locals.log, appServices().keys.sealKey, workspace.id, provider, form.data, new Date());
    return { saved: provider };
  },
  remove: async event => {
    const chosen = await target(event);
    if (!chosen.ok) return chosen.failure;
    if (!(await removeProviderKey(webDatabase().db, event.locals.log, chosen.workspace.id, chosen.provider))) return formError(404, `No ${PROVIDERS[chosen.provider].name} key is saved.`, chosen.values);
    return { removed: chosen.provider };
  }
};
