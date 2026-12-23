import { MONTH_DAYS } from '#lib/search/estimate.js';
import { appServices } from '#lib/server/app.js';
import { REPLY_CREDITS } from '#lib/server/assistant.js';
import { placesLeft } from '#lib/server/billing/lifetime.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { PROVIDERS } from '#lib/server/providers/registry.js';
import { CREDITS, FREQUENCIES, FREQUENCY_MS } from '#lib/server/runner/plan.js';
import { FREQUENCY_LABELS } from '#lib/server/search-builder.js';
import type { SearchProviderId } from '#lib/server/search/adapter.js';
import { ADAPTERS } from '#lib/server/search/run.js';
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
    engines: (Object.keys(CREDITS) as SearchProviderId[]).map(id => ({ id, name: PROVIDERS[id].name, ...CREDITS[id], eachSite: ADAPTERS[id].sitesPerCall === 1 })),
    replyCredits: REPLY_CREDITS,
    monthDays: MONTH_DAYS,
    frequencies: FREQUENCIES.map(id => ({ id, label: FREQUENCY_LABELS[id], runs: Math.round((MONTH_DAYS * DAY_MS) / FREQUENCY_MS[id]) }))
  };
};
