import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, rulesTold } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { claudeClient, ClaudeDeclined } from './claude.js';
import { STANDARD_MODELS } from './models.js';
import type { OfferKind } from '../../search/offers.js';
import { scorePost, sharedBrief, type PostText, type ScoringBrief } from './score.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const good = { type: 'request', intent: 85, summary: 'Wants a pool built.', location: 'Austin, Texas', budget: '$50,000' };
const brief: ScoringBrief = {
  sells: 'service',
  offer: 'I’m John Smith (john@pools.com). Custom pools in Austin',
  business: { industry: 'Pools', services: 'Gunite pools. Regards, John Smith', rates: '$150 an hour, call 512-555-0147', area: 'Austin', portfolio: ['https://pools.example/work'] },
  phrases: ['need a pool builder'],
  examples: [
    { title: 'Pool quote? Ask for Dave', summary: 'Wants a quote, call 512-555-0147.', relevant: true },
    { title: null, summary: 'Sells pumps.', relevant: false }
  ]
};
const post: PostText = { title: 'Contact Maria Silva about a pool', snippet: 'Email maria@x.com or @maria_s. Budget $50,000 in Austin, Texas' };
const scored = (output: unknown, tries = 1, asked = brief) => {
  for (let n = 0; n < tries; n += 1) standIn.answer(MESSAGES_PATH, claudeAnswer(output));
  const { logger } = captureLogs();
  return scorePost({ client: claudeClient(logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.reading }, logger, new AbortController().signal, sharedBrief(asked), post);
};

describe('scorePost', () => {
  it('sends the search and the post with every contact detail and name taken out, and returns the score', async () => {
    expect(await scored(good)).toEqual(good);
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked.model).toBe('claude-haiku-5-5');
    expect(asked.context).toEqual({
      offer: 'I’m [name] ([email]). Custom pools in Austin',
      business: { industry: 'Pools', services: 'Gunite pools. Regards, [name]', rates: '$150 an hour, call [phone]', area: 'Austin' },
      phrases: ['need a pool builder'],
      examples: [
        { title: 'Pool quote? Ask for [name]', summary: 'Wants a quote, call [phone].', relevant: true },
        { title: null, summary: 'Sells pumps.', relevant: false }
      ]
    });
    expect(asked.input).toEqual({ title: 'Contact [name] about a pool', text: 'Email [email] or [username]. Budget $50,000 in Austin, Texas' });
  });

  it('judges a post by who would buy a product or hire for a service, as the search says', async () => {
    const toldFor = async (sells: OfferKind) => {
      await scored(good, 1, { ...brief, sells });
      return claudeRequest(standIn.received().at(-1)!).system;
    };
    const rules = {
      product: ['how likely the writer is to buy', '"request" when the writer asks for a product', 'the writer is not looking for a product', '70 or more only when the writer looks for such a product', 'under 10 for people who sell or promote something themselves', 'needs what the offer says it does not do or serve', 'location: where the writer is'],
      service: ['how likely the writer is to hire', '"request" when the writer asks for someone to do the work', 'the writer is not looking to hire', '70 or more only when the writer wants to hire', 'under 10 for sellers and people looking for work', 'names a place the seller cannot serve', 'location: where the work is']
    };
    expect(rulesTold(await toldFor('product'), rules)).toEqual({ product: rules.product, service: [] });
    expect(rulesTold(await toldFor('service'), rules)).toEqual({ product: [], service: rules.service });
  });

  it('takes the ends of the scale and a post that gives no place or budget', async () => {
    for (const intent of [0, 100]) expect(await scored({ ...good, intent, location: null, budget: null })).toEqual({ ...good, intent, location: null, budget: null });
  });

  it.each([
    ['a score off the scale', { ...good, intent: 101 }],
    ['a score below it', { ...good, intent: -1 }],
    ['part of a point', { ...good, intent: 50.5 }],
    ['a label it does not have', { ...good, type: 'spam' }],
    ['a blank summary', { ...good, summary: '  ' }],
    ['a summary as long as a post', { ...good, summary: 'a'.repeat(401) }],
    ['a missing field', { type: 'job', intent: 5, summary: 'A job.' }]
  ])('never takes %s', async (_what, output) => {
    await expect(scored(output, 3)).rejects.toBeInstanceOf(ClaudeDeclined);
  });
});
