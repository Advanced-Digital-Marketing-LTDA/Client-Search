import type { RequestEvent } from '@sveltejs/kit';
import { COUNTRY_OPTIONS } from '#lib/countries.js';
import { appServices } from '#lib/server/app.js';
import { wordsFor } from '#lib/server/assistant.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { assistantContext, claudeProblem, missingKeys } from '#lib/server/claude-requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { fieldError, readForm } from '#lib/server/forms.js';
import { addInstagramSearch, creditsFor, instagramSearchForm, MOST_OTHER_WORDS, suggestForm, WORD_CREDITS } from '#lib/server/instagram/searches.js';
import { limitForm, LIMITS } from '#lib/server/limits.js';
import { searchName } from '#lib/server/map/leads.js';
import { contextOf, deleteAction, limited, notBegun, runAction, searchesOwner } from '#lib/server/map/requests.js';
import { mapSearchesOf, RUN_KINDS } from '#lib/server/map/searches.js';
import { takesCredits } from '#lib/server/search-builder.js';
import type { OwnedWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchesOwner(event, 'instagram');
  const { db } = webDatabase();
  const credits = takesCredits(appServices().keys, workspace);
  const searches = await mapSearchesOf(db, event.locals.log, workspace.id, 'instagram');
  return {
    searches,
    left: credits ? await creditBalance(db, workspace.id) : null,
    wordCredits: credits ? WORD_CREDITS : null,
    mostWords: MOST_OTHER_WORDS,
    countries: COUNTRY_OPTIONS,
    /** The country of the newest search, which the next one is likely in too. */
    country: searches[0]?.country ?? ''
  };
};

/** Asks Claude for the words and fills the form with them, or says what the user can do when there are none. */
async function suggested(event: RequestEvent, workspace: OwnedWorkspace, values: { kind: string; place: string; country: string; words: string }) {
  const down = 'Try again in a minute, or write the words yourself.';
  try {
    const words = await wordsFor(assistantContext(event), workspace.id, { kind: values.kind, place: values.place });
    if (words === 'no-key') return fieldError(409, 'words', missingKeys(workspace, ['Claude']), values);
    if (words === 'declined') return fieldError(422, 'words', 'Claude could not suggest words for this kind of company. Reword it, or write the words yourself.', values);
    if (words === 'unusable') return fieldError(503, 'words', 'Claude’s words could not be used. Try again, or write them yourself.', values);
    return { suggested: words.length, values: { ...values, words: words.join('\n') } };
  } catch (err) {
    const { status, message } = claudeProblem(event.locals.log, err, workspace, down);
    return fieldError(status, 'words', message, values);
  }
}

export const actions: Actions = {
  suggest: async event => {
    const workspace = await searchesOwner(event, 'instagram');
    const form = await readForm(event.request, suggestForm);
    if (!form.ok) return form.failure;
    const refused = await limitForm(event, [[LIMITS.drafts, signedIn(event).user.id]], form.data);
    return refused ?? suggested(event, workspace, form.data);
  },
  add: async event => {
    const workspace = await searchesOwner(event, 'instagram');
    const form = await readForm(event.request, instagramSearchForm);
    if (!form.ok) return form.failure;
    const { kind, place, country, words } = form.data;
    const values = { kind, place, country, words: words.join('\n') };
    const refused = await limited(event, values);
    if (refused) return refused;
    const added = await addInstagramSearch(contextOf(event), workspace.id, form.data);
    return typeof added === 'string' ? notBegun(event, { workspace, providers: RUN_KINDS.instagram.providers, why: added }, { values, most: creditsFor(form.data) }) : { began: searchName(form.data) };
  },
  run: runAction('instagram'),
  delete: deleteAction('instagram')
};
