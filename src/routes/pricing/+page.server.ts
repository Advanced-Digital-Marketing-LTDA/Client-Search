import { MONTH_DAYS } from '#lib/search/estimate.js';
import { appServices } from '#lib/server/app.js';
import { REPLY_CREDITS } from '#lib/server/assistant.js';
import { placesLeft } from '#lib/server/billing/lifetime.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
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
    engines: ENGINES.toSorted((one, other) => one.perPost - other.perPost || one.perCall - other.perCall).map(({ id, name, perCall, perPost, sitesPerCall }) => ({ id, name, perCall, perPost, eachSite: sitesPerCall === 1 })),
    replyCredits: REPLY_CREDITS,
    monthDays: MONTH_DAYS,
    frequencies: SCHEDULES.map(({ id, label, ms }) => ({ id, label, runs: Math.round((MONTH_DAYS * DAY_MS) / ms) }))
  };
};
