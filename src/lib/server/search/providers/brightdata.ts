import { z } from 'zod';
import { credential, envelope, operatorQuery, parseItems, postJson, webUrl, type SearchAdapter } from '../adapter.js';
import { GOOGLE_LANGUAGE, GOOGLE_WINDOW, tbsOf } from './google.js';

const item = z.object({ link: webUrl, title: z.string(), description: z.string() });

/** Bright Data SERP API: one Google results page a call, read as JSON, one site a call through site:. */
export const brightdata: SearchAdapter = {
  provider: 'brightdata',
  sitesPerCall: 1,
  paths: true,
  sites: null,
  window: GOOGLE_WINDOW,
  request(call, credentials, endpoints) {
    const google = new URL('https://www.google.com/search');
    google.search = new URLSearchParams({ q: operatorQuery(call, true), tbs: tbsOf(call.window), ...(call.language !== null && { lr: `lang_${call.language}`, hl: GOOGLE_LANGUAGE[call.language] }) }).toString();
    return postJson(endpoints.brightdata, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, { zone: credential(credentials, 'zone'), url: google.toString(), format: 'json' });
  },
  async parse(body) {
    const { organic } = envelope('Bright Data', body, z.object({ organic: z.array(z.unknown()) }));
    const { items, skipped } = parseItems(organic, item);
    return { results: items.map(found => ({ url: found.link, title: found.title, snippet: found.description, published: null })), skipped, postsFetched: 0 };
  }
};
