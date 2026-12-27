import { MOST_LISTINGS } from '#lib/map.js';
import { failedEmails } from '#lib/server/alerts/email.js';
import { isReachable } from '#lib/server/alerts/tasks.js';
import { appServices } from '#lib/server/app.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { searchName } from '#lib/server/map/leads.js';
import { listingQuery, listingsOf } from '#lib/server/map/listings.js';
import { contextOf, GONE, limited, loadList, markAction, notBegun, searchesOwner, searchForm } from '#lib/server/map/requests.js';
import { NEW_REVIEWS } from '#lib/server/map/look-around.js';
import { PLACE_CREDITS } from '#lib/server/map/searches.js';
import { LISTING_CREDITS, unwatchSearch, watchesOf, watchForm, watchSearch } from '#lib/server/map/watches.js';
import { takesCredits } from '#lib/server/search-builder.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchesOwner(event, 'google');
  const { db } = webDatabase();
  const list = await loadList(event, 'google', listingQuery, ({ logger, clock }, workspaceId, query) => listingsOf(db, logger, { workspaceId, now: clock() }, query));
  const now = new Date();
  const failed = await failedEmails(db, event.locals.log, workspace.id, now);
  const credits = takesCredits(appServices().keys, workspace);
  return {
    ...list,
    watches: (await watchesOf(db, event.locals.log, workspace.id)).map(search => ({ ...search, emailFailedAt: failed.get(search.id) ?? null })),
    reachable: await isReachable(db, workspace.id, now),
    left: credits ? await creditBalance(db, workspace.id) : null,
    takes: { place: PLACE_CREDITS, listing: LISTING_CREDITS, reviews: NEW_REVIEWS },
    choices: MOST_LISTINGS.map(most => ({ most, credits: credits ? most * LISTING_CREDITS : null }))
  };
};

export const actions: Actions = {
  mark: markAction('google'),
  watch: async event => {
    const workspace = await searchesOwner(event, 'google');
    const form = await readForm(event.request, watchForm);
    if (!form.ok) return form.failure;
    const { search: searchId, ...wish } = form.data;
    const refused = await limited(event);
    if (refused) return refused;
    const watched = await watchSearch(contextOf(event), { workspaceId: workspace.id, source: 'google', searchId }, wish);
    if (typeof watched !== 'string') return { watching: searchName(watched) };
    return watched === 'missing' ? formError(404, GONE) : notBegun(event, { workspace, providers: ['googlemaps'], why: watched });
  },
  unwatch: async event => {
    const { id: workspaceId } = await searchesOwner(event, 'google');
    const form = await readForm(event.request, searchForm);
    if (!form.ok) return form.failure;
    if (!(await unwatchSearch(contextOf(event), { workspaceId, searchId: form.data.search }))) return formError(404, 'That search is not watched any more.');
    return { unwatched: true };
  }
};
