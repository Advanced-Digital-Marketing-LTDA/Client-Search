import { COUNTRY_OPTIONS, countryName } from '#lib/countries.js';
import { appServices } from '#lib/server/app.js';
import { jobSearchesFor } from '#lib/server/assistant.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { searchName } from '#lib/server/map/leads.js';
import { contextOf, deleteAction, limited, notBegun, runAction, searchesOwner, suggestAction } from '#lib/server/map/requests.js';
import { mapSearchesOf, RUN_KINDS } from '#lib/server/map/searches.js';
import { addOpeningsSearch, creditsFor, MOST_TYPES, openingsSearchForm, SEARCH_CREDITS, suggestForm } from '#lib/server/openings/searches.js';
import { takesCredits } from '#lib/server/search-builder.js';
import { JOB_COUNTRIES } from '#lib/server/search/providers/prismcrawl.js';
import { MOST_WORDS } from '#lib/server/search/words.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchesOwner(event, 'jobs');
  const { db } = webDatabase();
  const credits = takesCredits(appServices().keys, workspace);
  const searches = await mapSearchesOf(db, event.locals.log, workspace.id, 'jobs');
  return {
    searches,
    left: credits ? await creditBalance(db, workspace.id) : null,
    searchCredits: credits ? SEARCH_CREDITS : null,
    mostSearches: MOST_WORDS,
    mostTypes: MOST_TYPES,
    countries: COUNTRY_OPTIONS.filter(({ id }) => JOB_COUNTRIES.includes(id)),
    /** The country of the newest search, which the next one is likely in too. */
    country: searches[0]?.country ?? ''
  };
};

export const actions: Actions = {
  suggest: suggestAction('jobs', suggestForm, { about: 'service', wordsFor: (context, workspaceId, { kind: service, businessTypes, country }) => jobSearchesFor(context, workspaceId, { service, businessTypes, country: countryName(country) }) }),
  add: async event => {
    const workspace = await searchesOwner(event, 'jobs');
    const form = await readForm(event.request, openingsSearchForm);
    if (!form.ok) return form.failure;
    const { kind, country, businessTypes, words } = form.data;
    const values = { kind, country, businessTypes: businessTypes.join('\n'), words: words.join('\n') };
    const refused = await limited(event, values);
    if (refused) return refused;
    const added = await addOpeningsSearch(contextOf(event), workspace.id, form.data);
    return typeof added === 'string' ? notBegun(event, { workspace, providers: RUN_KINDS.jobs.providers, why: added }, { values, most: creditsFor(form.data) }) : { began: searchName({ kind, place: countryName(country) }) };
  },
  run: runAction('jobs'),
  delete: deleteAction('jobs')
};
