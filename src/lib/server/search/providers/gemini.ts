import { z } from 'zod';
import { credential, envelope, inLanguage, parseItems, postJson, quotedList, siteOperator, webUrl, type ProviderCall, type SearchAdapter } from '../adapter.js';
import { dayBounds, isoDay } from '../window.js';

const chunk = z.object({ web: z.object({ uri: webUrl }) });
const support = z.object({ segment: z.object({ text: z.string() }), groundingChunkIndices: z.array(z.number().int().nonnegative()) });
const candidate = z.object({ finishReason: z.string(), groundingMetadata: z.object({ groundingChunks: z.array(z.unknown()).optional(), groundingSupports: z.array(z.unknown()).optional() }).optional() });
const response = z.object({ candidates: z.tuple([candidate], candidate) });

/**
 * Gemini has no site or date filter of its own, so both go in the request in words. Its results carry no date, so only
 * the site is checked afterwards; the date rests on the request alone, and the runner logs how many finds are undated.
 */
export function promptOf(call: ProviderCall): string {
  if (call.window.kind !== 'range') throw new Error('Gemini takes only a date range');
  const { first, last } = dayBounds(call.window);
  const sites = call.filters.length > 0 ? ` Only pages on ${call.filters.map(filter => siteOperator(filter, true)).join(', ')}.` : '';
  const evenly = call.filters.length > 1 ? ' Search each of these sites, and favor none of them.' : '';
  const leaveOut = call.exclusions.length > 0 ? ` Leave out pages whose title says ${quotedList(call.exclusions)}.` : '';
  // Its sentences stand for the post's text when it is scored, so they are written in the same language.
  const { written, told } = inLanguage(call);
  return `Search Google for public posts${written} where someone asks for, wants to buy, wants to hire or complains of: ${call.text}.${sites}${evenly} Only posts published from ${isoDay(first)} to ${isoDay(last)}.${leaveOut} Name each post you find in one sentence${told}.`;
}

/** Gemini with Grounding with Google Search: each find is a page its answer is grounded on, with the sentences grounded on it. */
export const gemini: SearchAdapter = {
  provider: 'gemini',
  sitesPerCall: null,
  paths: true,
  sites: null,
  buyersOnly: true,
  window: { recency: [], range: 'day' },
  request(call, credentials, endpoints) {
    return postJson(endpoints.gemini, { 'x-goog-api-key': credential(credentials, 'apiKey') }, { contents: [{ role: 'user', parts: [{ text: promptOf(call) }] }], tools: [{ google_search: {} }] });
  },
  async parse(body, tools) {
    const [first] = envelope('Gemini', body, response).candidates;
    if (first.finishReason !== 'STOP') throw new Error(`Gemini stopped its answer early: ${first.finishReason}`);
    // An answer Gemini gave without searching has no grounding, and so no finds.
    const chunks = first.groundingMetadata?.groundingChunks ?? [];
    const { items: supports, skipped: badSupports } = parseItems(first.groundingMetadata?.groundingSupports ?? [], support);
    const results = [];
    let skipped = badSupports;
    for (const [index, raw] of chunks.entries()) {
      const parsed = chunk.safeParse(raw);
      if (!parsed.success) {
        skipped += 1;
        continue;
      }
      const url = await tools.resolveRedirect(parsed.data.web.uri);
      if (url === null) {
        skipped += 1;
        continue;
      }
      const snippet = supports.filter(entry => entry.groundingChunkIndices.includes(index)).map(entry => entry.segment.text).join(' ');
      results.push({ url, title: null, snippet, published: null });
    }
    return { results, skipped, postsFetched: 0 };
  }
};
