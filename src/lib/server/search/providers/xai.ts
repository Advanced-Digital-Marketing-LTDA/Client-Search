import { z } from 'zod';
import { credential, envelope, inLanguage, postJson, ProviderRefusal, quotedList, type SearchAdapter } from '../adapter.js';
import { isoDay, nextDay } from '../window.js';

/** X post ids carry the time they were posted: milliseconds since X's epoch, above the id's low 22 bits. */
const X_EPOCH_MS = 1_288_834_974_657n;
const POST = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d{1,20})(?:[/?#]|$)/;

/** The post id in a link to an X post, or null when the link is not one. */
export function postIdOf(url: string): string | null {
  return POST.exec(url)?.[1] ?? null;
}

export const postedAt = (id: string) => new Date(Number((BigInt(id) >> 22n) + X_EPOCH_MS));

const citation = z.object({ type: z.literal('url_citation'), url: z.string(), start_index: z.number().int().nonnegative() });
const message = z.object({ type: z.literal('message'), content: z.array(z.object({ type: z.string() }).passthrough()) });
const outputText = z.object({ text: z.string(), annotations: z.array(z.unknown()).optional() });
const response = z.object({
  status: z.string(),
  error: z.unknown().optional(),
  incomplete_details: z.unknown().optional(),
  output: z.array(z.object({ type: z.string() }).passthrough()),
  usage: z.object({ server_side_tool_usage_details: z.object({ x_posts_fetched: z.number().int().nonnegative() }) })
});

/**
 * The line of the answer that a citation closes: what Grok says the post says. xAI counts `start` in characters, as
 * Python does, so it is counted in code points here rather than in JavaScript's UTF-16 units.
 */
function lineBefore(text: string, start: number): string {
  const before = [...text].slice(0, start).join('');
  return before.slice(before.lastIndexOf('\n') + 1).trim();
}

/** xAI X Search through Grok: X posts only, by whole UTC days. Each find is a post Grok cites, with the line it wrote about it. */
export const xai: SearchAdapter = {
  provider: 'xai',
  sitesPerCall: null,
  paths: false,
  sites: ['x'],
  buyersOnly: true,
  window: { recency: [], range: 'day' },
  request(call, credentials, endpoints) {
    if (call.window.kind !== 'range') throw new Error('xAI takes only a date range');
    const leaveOut = call.exclusions.length > 0 ? ` Leave out posts that say ${quotedList(call.exclusions)}.` : '';
    // What it writes of a post stands for the post's text when it is scored, so it is written in the same language.
    const { written, told } = inLanguage(call);
    const prompt = `Find X posts${written} where someone asks for, wants to buy, wants to hire or complains of: ${call.text}.${leaveOut} For each post, write one line${told} saying what it asks for or complains of, then cite the post.`;
    return postJson(endpoints.xai, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, {
      model: 'grok-4.7',
      input: [{ role: 'user', content: prompt }],
      // from_date is inclusive and to_date exclusive, so the last day searched is the span's last.
      tools: [{ type: 'x_search', from_date: isoDay(call.window.since), to_date: isoDay(nextDay(call.window.until)) }]
    });
  },
  async parse(body) {
    const answer = envelope('xAI', body, response);
    if (answer.status !== 'completed') throw new ProviderRefusal(`xAI answered with status ${answer.status}`, answer.error ?? answer.incomplete_details ?? null);
    const messages = envelope('xAI', answer.output.filter(item => item.type === 'message'), z.array(message));
    const texts = envelope(
      'xAI',
      messages.flatMap(item => item.content.filter(part => part.type === 'output_text')),
      z.array(outputText)
    );
    const seen = new Set<string>();
    const results = [];
    let skipped = 0;
    for (const { text, annotations = [] } of texts) {
      for (const raw of annotations) {
        const cited = citation.safeParse(raw);
        const id = cited.success ? postIdOf(cited.data.url) : null;
        if (!cited.success || id === null) {
          skipped += 1;
          continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        results.push({ url: `https://x.com/i/status/${id}`, title: null, snippet: lineBefore(text, cited.data.start_index), published: { at: postedAt(id), precision: 'time' as const } });
      }
    }
    return { results, skipped, postsFetched: answer.usage.server_side_tool_usage_details.x_posts_fetched };
  }
};
