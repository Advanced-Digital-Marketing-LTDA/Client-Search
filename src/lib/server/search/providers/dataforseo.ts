import { z } from 'zod';
import { credential, envelope, operatorQuery, parseItems, postJson, ProviderRefusal, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { DEFAULT_LANGUAGE, type Language } from '../../../search/languages.js';
import { GOOGLE_LANGUAGE, GOOGLE_WINDOW, tbsOf } from './google.js';

const OK = 20000;
/** Where Google is asked from for each language: the United States, Spain and Brazil. DataForSEO needs a location and a language on every task. */
const LOCATION: Record<Language, number> = { en: 2840, es: 2724, pt: 2076 };

const status = { status_code: z.number(), status_message: z.string() };
const answered = z.object(status);
const response = z.object({ tasks: z.array(z.unknown()) });
const task = z.object({ result: z.array(z.object({ items: z.array(z.unknown()).nullable() })) });
const item = z.object({ type: z.string() }).passthrough();
const organic = z.object({ type: z.literal('organic'), url: webUrl, title: z.string(), description: z.string().nullable(), timestamp: publishedField });

/** DataForSEO Google Organic, live: the first 10 results, one site a call through site:. */
export const dataforseo: SearchAdapter = {
  provider: 'dataforseo',
  sitesPerCall: 1,
  paths: true,
  sites: null,
  window: GOOGLE_WINDOW,
  request(call, credentials, endpoints) {
    const basic = Buffer.from(`${credential(credentials, 'login')}:${credential(credentials, 'password')}`).toString('base64');
    // A search for posts in any language still has to name one.
    const language = call.language ?? DEFAULT_LANGUAGE;
    return postJson(endpoints.dataforseo, { authorization: `Basic ${basic}` }, [
      { keyword: operatorQuery(call, true), location_code: LOCATION[language], language_code: GOOGLE_LANGUAGE[language], depth: 10, search_param: `&tbs=${tbsOf(call.window)}` }
    ]);
  },
  async parse(body) {
    // The status comes first: an answer that is not OK may carry no tasks at all.
    const call = envelope('DataForSEO', body, answered);
    if (call.status_code !== OK) throw new ProviderRefusal(`DataForSEO answered ${call.status_code}`, call.status_message);
    const [first] = envelope('DataForSEO', body, response).tasks;
    if (first === undefined) throw new Error('DataForSEO answered with no task');
    const state = envelope('DataForSEO', first, answered);
    if (state.status_code !== OK) throw new ProviderRefusal(`DataForSEO’s task answered ${state.status_code}`, state.status_message);
    // Other result types (ads, maps, related searches) are not posts, so only organic items count; a malformed one is skipped.
    const all = envelope('DataForSEO', first, task).result.flatMap(result => result.items ?? []);
    const { items: typed, skipped: untyped } = parseItems(all, item);
    const { items, skipped } = parseItems(
      typed.filter(entry => entry.type === 'organic'),
      organic
    );
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.description ?? '', published: found.timestamp })), skipped: untyped + skipped, postsFetched: 0 };
  }
};
