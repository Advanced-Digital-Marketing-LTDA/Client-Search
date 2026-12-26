import { MOST_BUSINESSES } from '#lib/map.js';
import { appServices } from '#lib/server/app.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { searchName } from '#lib/server/map/leads.js';
import { contextOf, deleteAction, limited, notBegun, runAction, searchesOwner } from '#lib/server/map/requests.js';
import { addMapSearch, creditsAtMost, mapSearchesOf, mapSearchForm, RUN_KINDS } from '#lib/server/map/searches.js';
import { takesCredits } from '#lib/server/search-builder.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchesOwner(event, 'google');
  const { db } = webDatabase();
  const credits = takesCredits(appServices().keys, workspace);
  return {
    searches: await mapSearchesOf(db, event.locals.log, workspace.id, 'google'),
    left: credits ? await creditBalance(db, workspace.id) : null,
    choices: MOST_BUSINESSES.map(most => ({ most, credits: credits ? creditsAtMost(most) : null }))
  };
};

export const actions: Actions = {
  add: async event => {
    const workspace = await searchesOwner(event, 'google');
    const form = await readForm(event.request, mapSearchForm);
    if (!form.ok) return form.failure;
    const { kind, place, most } = form.data;
    const values = { kind, place, most: String(most) };
    const refused = await limited(event, values);
    if (refused) return refused;
    const added = await addMapSearch(contextOf(event), workspace.id, form.data);
    return typeof added === 'string' ? notBegun(event, { workspace, providers: RUN_KINDS.google.providers, why: added }, { values, most: creditsAtMost(most) }) : { began: searchName(form.data) };
  },
  run: runAction('google'),
  delete: deleteAction('google')
};
