import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, rulesMistold } from '../testing/claude-stand-in.js';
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

const good = { inLanguage: true, type: 'request', intent: 85, summary: 'Wants a pool built.', location: 'Austin, Texas', budget: '$50,000' };
/** What is returned for a post whose budget is in none of the search's units. */
const unpriced = { budgetAmount: null, budgetUnit: null, budgetCurrency: null };
const brief: ScoringBrief = {
  language: 'en',
  sells: 'service',
  offer: 'I’m John Smith (john@pools.com). Custom pools in Austin',
  audience: 'Homeowners, ask dave@pools.com',
  painPoints: ['calls to 512-555-0147 go unanswered'],
  charges: 'job',
  minBudgets: [],
  business: { industry: 'Pools', services: 'Gunite pools. Regards, John Smith', rates: '$150 an hour, call 512-555-0147', area: 'Austin', portfolio: ['https://pools.example/work'] },
  phrases: ['need a pool builder'],
  examples: [
    { title: 'Pool quote? Ask for Dave', summary: 'Wants a quote, call 512-555-0147.', relevant: true },
    { title: null, summary: 'Sells pumps.', relevant: false }
  ]
};
const post: PostText = { title: 'Contact Maria Silva about a pool', snippet: 'Email maria@x.com or @maria_s. Budget $50,000 in Austin, Texas' };
const scored = (output: unknown, tries = 1, asked = brief, { logger } = captureLogs()) => {
  for (let n = 0; n < tries; n += 1) standIn.answer(MESSAGES_PATH, claudeAnswer(output));
  return scorePost({ client: claudeClient(logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.reading }, logger, new AbortController().signal, sharedBrief(asked), post).then(({ inLanguage, score }) => ({ inLanguage, ...score }));
};

describe('scorePost', () => {
  it('has Claude tell whether a post is in the language of the search, and scores one that is not 0', async () => {
    for (const [language, name] of [['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese']] as const) {
      expect(await scored({ ...good, inLanguage: false, intent: 95 }, 1, { ...brief, language })).toMatchObject({ inLanguage: false, intent: 0, summary: good.summary });
      const asked = claudeRequest(standIn.received().at(-1)!);
      expect(asked.system).toMatch(new RegExp(`- inLanguage: true when the post is written in ${name}`));
      expect(asked.output_config.format.schema.required).toContain('inLanguage');
    }
  });

  it('sends the search and the post with every contact detail and name taken out, and returns the score', async () => {
    expect(await scored(good)).toEqual({ ...good, ...unpriced });
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked.model).toBe('claude-haiku-5-5');
    expect(asked.context).toEqual({
      offer: 'I’m [name] ([email]). Custom pools in Austin',
      audience: 'Homeowners, ask [email]',
      painPoints: ['calls to [phone] go unanswered'],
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
      product: ['how likely the writer is to buy', '"request" when the writer asks for a product', 'the writer is not looking for a product', '85 or more only when the writer looks for such a product', '70 to 84 when the writer tells of that problem', 'would not be the one to buy', 'under 10 for people who sell or promote something themselves', 'needs what the offer says it does not do or serve', 'location: where the writer is'],
      service: ['how likely the writer is to hire', '"request" when the writer asks for someone to do the work', 'the writer is not looking to hire', '70 or more only when the writer wants to hire', 'under 10 for sellers and people looking for work', 'names a place the seller cannot serve', 'location: where the work is']
    };
    expect(await rulesMistold(toldFor, rules)).toEqual([]);
  });

  it.each(['service', 'product'] as const)('counts a writer in the audience who tells of a pain point, asking for nothing, for a %s', async sells => {
    await scored(good, 1, { ...brief, sells });
    expect(standIn.received().slice(-1).map(call => claudeRequest(call).system)).toEqual([expect.stringMatching(/they go before those ranges: give at least 70 to a writer in that audience who tells of one of those pain points[^.]*even when they ask for nothing[^.]*would not be the one to pay[^.]*unless they sell[^]*by what they mean, not by their words[^]*only the site, app or place differs[^.]*give 50 to 69[^.]*take nothing off for it/)]);
  });

  it('scores for a search saved without an audience or pain points', async () => {
    await scored(good, 1, { ...brief, audience: null, painPoints: null });
    expect(standIn.received().slice(-1).map(call => claudeRequest(call).context)).toMatchObject([{ audience: null, painPoints: null }]);
  });

  it('takes the ends of the scale and a post that gives no place', async () => {
    for (const intent of [0, 100]) expect(await scored({ ...good, intent, location: null })).toEqual({ ...good, ...unpriced, intent, location: null });
  });

  it.each([[100, 80], [60, 40], [20, 0], [19, 0], [0, 0]])('scores a post Claude gives %i that names no budget %i for a service, and leaves it for a product', async (intent, lowered) => {
    const scoreFor = async (sells: OfferKind) => (await scored({ ...good, intent, budget: null }, 1, { ...brief, sells })).intent;
    expect([await scoreFor('service'), await scoreFor('product')]).toEqual([lowered, intent]);
  });

  it.each([[100, 9], [10, 9], [9, 9], [4, 4]])('scores an ad for an employee Claude gives %i no more than %i for a service, whatever it pays, and leaves it for a product', async (intent, most) => {
    const scoreFor = async (sells: OfferKind, type = 'job') => (await scored({ ...good, type, intent, budget: '$80,000 a year' }, 1, { ...brief, sells })).intent;
    expect([await scoreFor('service'), await scoreFor('product'), await scoreFor('service', 'gig')]).toEqual([most, intent, intent]);
  });

  it('takes the points for naming no budget off an ad for an employee before the most it can score', async () => {
    expect((await scored({ ...good, type: 'job', intent: 25, budget: null })).intent).toBe(5);
  });

  const priced = { ...brief, minBudgets: [{ amount: 50, unit: 'design', currency: 'BRL' }, { amount: 700, unit: 'month', currency: 'EUR' }] } satisfies ScoringBrief;

  it('asks which of the search’s units a budget is in and for its currency, without telling the minimums, and keeps the amount', async () => {
    const answer = { ...good, budget: '$120 for 4 designs', priced: { unit: 1, amount: 30 } };
    expect(await scored(answer, 1, priced)).toEqual({ ...good, budget: '$120 for 4 designs', budgetAmount: 30, budgetUnit: 'design', budgetCurrency: 'BRL' });
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked.context.units).toEqual([{ number: 1, unit: 'design', currency: 'Brazilian reais' }, { number: 2, unit: 'month', currency: 'euros' }]);
    expect(JSON.stringify(asked.context)).not.toContain('700');
    expect(asked.system).toMatch(/- priced: .* in the "currency" of that unit.* convert a budget in another currency/);
    expect(asked.system).not.toContain('US dollars');
    expect(asked.output_config.format.schema.required).toContain('priced');
    expect(await scored({ ...answer, priced: { unit: 2, amount: 0 } }, 1, priced)).toMatchObject({ budgetAmount: 0, budgetUnit: 'month', budgetCurrency: 'EUR' });
  });

  it('keeps a budget that is in none of the units as the post writes it, and asks for none without units', async () => {
    expect(await scored({ ...good, priced: null }, 1, priced)).toEqual({ ...good, ...unpriced });
    await scored(good);
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked.context).not.toHaveProperty('units');
    expect(asked.system).not.toMatch(/priced/);
    expect(asked.output_config.format.schema.required).not.toContain('priced');
  });

  it.each([
    [{ budget: null, priced: null }, { given: 85, intent: 65, budget: false, unit: null }],
    [{ priced: null }, { given: 85, intent: 85, budget: true, unit: null }],
    [{ priced: { unit: 2, amount: 30 } }, { given: 85, intent: 85, budget: true, unit: 2 }]
  ])('logs what became of the score and the budget of %j', async (answer, told) => {
    const logs = captureLogs();
    await scored({ ...good, ...answer }, 1, priced, logs);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Post scored', ...told }));
  });

  it.each([
    ['a unit the search does not have', { ...good, priced: { unit: 3, amount: 30 } }],
    ['a unit before the first', { ...good, priced: { unit: 0, amount: 30 } }],
    ['an amount below nothing', { ...good, priced: { unit: 1, amount: -1 } }],
    ['an amount for a post that gives no budget', { ...good, budget: null, priced: { unit: 1, amount: 30 } }],
    ['an answer that leaves the unit out', good]
  ])('never takes %s', async (_what, output) => {
    await expect(scored(output, 3, priced)).rejects.toBeInstanceOf(ClaudeDeclined);
  });

  it('judges by how the seller charges', async () => {
    const toldFor = async (charges: ScoringBrief['charges']) => {
      await scored(good, 1, { ...brief, charges });
      return claudeRequest(standIn.received().at(-1)!).system;
    };
    const [job, monthly, freeBuild] = [await toldFor('job'), await toldFor('monthly'), await toldFor('free_build')];
    expect(job).not.toMatch(/every month/);
    expect(monthly).toMatch(/charges every month/);
    expect(monthly).not.toMatch(/for free/);
    expect(freeBuild).toMatch(/builds for free and charges every month[^.]*take nothing off for a small one-off budget/);
    // The app takes the points off itself, so Claude must not do it too.
    expect(job).toMatch(/Take nothing off because the post gives no budget/);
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
