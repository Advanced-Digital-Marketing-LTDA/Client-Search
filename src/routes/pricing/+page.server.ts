import { creditsBySite, MONTH_DAYS, mostPerCall } from '#lib/search/estimate.js';
import { callFor } from '#lib/search/sites.js';
import { appServices } from '#lib/server/app.js';
import { REPLY_CREDITS } from '#lib/server/assistant.js';
import { placesLeft } from '#lib/server/billing/lifetime.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { PAGE_SIZE } from '#lib/server/map/google.js';
import { WEBSITE_CREDITS } from '#lib/server/map/checks.js';
import { PAGE_CREDITS, PLACE_CREDITS, RESULTS_CREDITS } from '#lib/server/map/searches.js';
import { PAGE_SIZE as RESULTS_PAGE_SIZE } from '#lib/server/search/providers/prismcrawl.js';
import { ENGINES, SCHEDULES } from '#lib/server/search-builder.js';
import { DAY_MS } from '#lib/server/search/window.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  if (appServices().billing === null) {
    event.locals.log.info('Pricing not shown: this server sells nothing');
    httpError(event.locals, 404, 'Not Found');
  }
  const places = await placesLeft(webDatabase().db);
  event.locals.log.debug({ places }, 'Pricing shown');
  return {
    places,
    signedIn: event.locals.user !== undefined,
    // Those that charge for each search first, from the fewest credits up.
    engines: ENGINES.toSorted((one, other) => one.perPost - other.perPost || mostPerCall(one.perCall) - mostPerCall(other.perCall)).map(({ id, name, perCall, perOpenCall, perPost, ...limits }) => ({ id, name, perCall: mostPerCall(perCall), bySite: creditsBySite(perCall), perOpenCall, perPost, callFor: mostPerCall(perCall) > 0 ? callFor(limits) : null })),
    replyCredits: REPLY_CREDITS,
    map: { place: PLACE_CREDITS, page: PAGE_CREDITS, businesses: PAGE_SIZE },
    websiteCredits: WEBSITE_CREDITS,
    instagram: { page: RESULTS_CREDITS, results: RESULTS_PAGE_SIZE },
    openings: { page: RESULTS_CREDITS },
    monthDays: MONTH_DAYS,
    frequencies: SCHEDULES.map(({ id, label, ms }) => ({ id, label, runs: Math.round((MONTH_DAYS * DAY_MS) / ms) }))
  };
};
