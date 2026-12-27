import { COUNTRY_OPTIONS } from '#lib/countries.js';
import { appServices } from '#lib/server/app.js';
import { wordsFor } from '#lib/server/assistant.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { addInstagramSearch, creditsFor, instagramSearchForm, MOST_OTHER_WORDS, suggestForm, WORD_CREDITS } from '#lib/server/instagram/searches.js';
import { searchName } from '#lib/server/map/leads.js';
import { contextOf, deleteAction, limited, notBegun, runAction, searchesOwner, suggestAction } from '#lib/server/map/requests.js';
import { mapSearchesOf, RUN_KINDS } from '#lib/server/map/searches.js';
import { takesCredits } from '#lib/server/search-builder.js';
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

export const actions: Actions = {
  suggest: suggestAction('instagram', suggestForm, { about: 'kind of company', wordsFor }),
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
