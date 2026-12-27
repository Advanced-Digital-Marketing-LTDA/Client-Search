import { OFFER_KINDS, type OfferKind } from '../../search/offers.js';
import type { Answer, Received, SearchStandIn } from './search-stand-in.js';

/** The path of Claude's Messages API, below the endpoint. */
export const MESSAGES_PATH = '/v1/messages';

/** A Messages API answer with the given structured output, or with `text` as it is when it is a string. */
export function claudeAnswer(output: unknown, overrides: Record<string, unknown> = {}): Answer {
  return {
    body: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 900, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ...overrides
    }
  };
}

/** What one call to the Messages API asked: its settings, the context and input it sent as JSON, and the pictures between them. */
export function claudeRequest(received: Received) {
  const body = JSON.parse(received.body) as { model: string; max_tokens: number; system: string; output_config: { effort: string; format: { type: string; schema: Record<string, unknown> } }; messages: { role: string; content: { type: string; text: string; source?: { type: string; media_type: string; data: string }; cache_control?: unknown }[] }[] };
  const { content } = body.messages[0]!;
  const [context, input] = [content.at(0), content.at(-1)];
  return { ...body, context: JSON.parse(context!.text) as Record<string, unknown>, input: JSON.parse(input!.text) as Record<string, unknown>, pictures: content.slice(1, -1) };
}

/** A score that fits any post. */
export const PLAIN_SCORE = { inLanguage: true, type: 'request', intent: 80, summary: 'Wants the work done.', location: null, budget: '$5,000' } as const;

/** Has the stand-in give every post `PLAIN_SCORE` unless a test queued another answer. */
export function answerScores(standIn: SearchStandIn): void {
  standIn.respond(MESSAGES_PATH, () => claudeAnswer(PLAIN_SCORE));
}

/** What is wrong with the instructions Claude is told for each kind of offer: the rules of its own kind they leave out, and those of the other kind they hold. */
export async function rulesMistold(toldFor: (sells: OfferKind) => Promise<string>, rules: Record<OfferKind, readonly string[]>): Promise<string[]> {
  const mistold: string[] = [];
  for (const sells of OFFER_KINDS) {
    const told = await toldFor(sells);
    for (const kind of OFFER_KINDS) mistold.push(...rules[kind].filter(rule => told.includes(rule) !== (kind === sells)).map(rule => `${sells}: ${rule}`));
  }
  return mistold;
}
