import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, rulesMistold } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import type { Language } from '../../search/languages.js';
import type { ChargeKind, OfferKind } from '../../search/offers.js';
import type { Minimum } from '../../search/budgets.js';
import type { Business } from '../business.js';
import { claudeClient, ClaudeDeclined } from './claude.js';
import { draftPainPoints, draftSearch, type Tried } from './draft.js';
import { STANDARD_MODELS } from './models.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const phrases = (count: number) => Array.from({ length: count }, (_, n) => `looking for builder ${String.fromCharCode(97 + n)}`);
const good = { phrases: phrases(10), exclusions: ['for hire', 'I offer'] };
interface Asked {
  offer?: string;
  audience?: string;
  painPoints?: string[];
  sells?: OfferKind;
  charges?: ChargeKind;
  minBudgets?: Minimum[];
  language?: Language;
  business?: Business | null;
  tried?: Tried | null;
}
const draft = (output: unknown, { offer = 'Custom pools', audience = 'Homeowners', painPoints = ['no builder calls back'], sells = 'service', charges = 'job', minBudgets = [], language = 'en', business = null, tried = null }: Asked = {}) => {
  standIn.respond(MESSAGES_PATH, () => claudeAnswer(output));
  const { logger } = captureLogs();
  return draftSearch({ client: claudeClient(logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.writing }, logger, new AbortController().signal, { offer, audience, painPoints, sells, charges, minBudgets, language }, business, tried);
};

describe('draftSearch', () => {
  it('sends the offer with contact details taken out, and returns the phrases and exclusions', async () => {
    expect(await draft(good, { offer: 'Custom pools in Austin, call 512-555-0147', audience: 'Homeowners, ask dave@pools.com', painPoints: ['calls to 512-555-0147 go unanswered', 'prices keep changing'] })).toEqual(good);
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked).toMatchObject({ model: 'claude-sonnet-5-6', output_config: { effort: 'low' }, input: { offer: 'Custom pools in Austin, call [phone]', audience: 'Homeowners, ask [email]', painPoints: ['calls to [phone] go unanswered', 'prices keep changing'] }, context: { business: null, tried: null } });
  });

  it('sends the phrases a preview was made with and the finds marked in it, with contact details taken out', async () => {
    await draft(good, { tried: { phrases: ['need a pool'], examples: [{ title: 'Pool wanted, call 512-555-0147', summary: 'Wants a pool.', relevant: true }, { title: null, summary: 'Sells pumps.', relevant: false }] } });
    expect(claudeRequest(standIn.received().at(-1)!)).toMatchObject({ input: { offer: 'Custom pools' }, context: { business: null, tried: { phrases: ['need a pool'], examples: [{ title: 'Pool wanted, call [phone]', summary: 'Wants a pool.', relevant: true }, { title: null, summary: 'Sells pumps.', relevant: false }] } } });
  });

  it('sends the trade and place of the business, without its rates or links and with contact details taken out', async () => {
    await draft(good, { business: { industry: 'Pools', services: 'Gunite pools, ask for Dave', rates: '$150 an hour', area: 'Austin', portfolio: ['https://pools.example/work'] } });
    expect(claudeRequest(standIn.received().at(-1)!).context).toEqual({ business: { industry: 'Pools', services: 'Gunite pools, ask for [name]', area: 'Austin' }, tried: null });
    await draft(good, { business: { industry: 'Pools', services: 'Gunite pools', rates: null, area: null, portfolio: [] } });
    expect(claudeRequest(standIn.received().at(-1)!).context).toEqual({ business: { industry: 'Pools', services: 'Gunite pools', area: null }, tried: null });
  });

  it('asks for the words of people who would buy a product, or hire for a service', async () => {
    const toldFor = async (sells: OfferKind) => {
      await draft(good, { sells });
      return claudeRequest(standIn.received().at(-1)!).system;
    };
    const rules = {
      product: ['people who would buy it', 'before they know this product', 'half of them ask for such a product', 'the rest tell of the problem it solves', "Never use the product's own name", 'promoting a product of their own', 'would quote when they tell of the problem'],
      service: ['people who want to hire for it', 'when asking for this work', 'from everyday words to trade words', 'is selling or looking for work instead', '"hire me"']
    };
    expect(await rulesMistold(toldFor, rules)).toEqual([]);
  });

  it('asks for buyers who fit how the seller charges, and for no words that draw low budgets once there is a smallest one', async () => {
    const toldFor = async (asked: Asked) => {
      await draft(good, asked);
      return claudeRequest(standIn.received().at(-1)!).system;
    };
    const [job, monthly, freeBuild, minimum] = [await toldFor({}), await toldFor({ charges: 'monthly' }), await toldFor({ charges: 'free_build' }), await toldFor({ minBudgets: [{ amount: 50, unit: 'design', currency: 'USD' }] })];
    expect(job).not.toMatch(/month|cheap/);
    expect(monthly).toMatch(/ongoing help/);
    expect(freeBuild).toMatch(/instead of upfront/);
    expect(minimum).toMatch(/turns down low budgets[^.]*"cheap"/);
  });

  it.each([['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese']] as const)('asks for phrases in the language of a search in %s, whatever the offer is written in', async (language, name) => {
    await draft(good, { language });
    const { system } = claudeRequest(standIn.received().at(-1)!);
    expect(system).toContain(`Write both in ${name}, whatever language the offer is written in`);
    expect(system).not.toContain('Write both in the language the offer');
  });

  it.each([[9, false], [10, true], [20, true], [21, false]])('of a draft of %i phrases, takes it: %s', async (count, taken) => {
    const drafted = draft({ ...good, phrases: phrases(count) });
    if (taken) expect((await drafted).phrases).toHaveLength(count);
    else await expect(drafted).rejects.toBeInstanceOf(ClaudeDeclined);
  });

  it.each([
    ['a phrase it repeats in other letters', { ...good, phrases: [...good.phrases.slice(1), 'LOOKING  for builder b'] }],
    ['a phrase with no word', { ...good, phrases: [...good.phrases, '!!!'] }],
    ['a phrase that holds a mark', { ...good, phrases: [...good.phrases, 'looking for [name]'] }],
    ['no exclusions', { ...good, exclusions: [] }],
    ['an exclusion it repeats', { ...good, exclusions: ['for hire', 'For Hire'] }],
    ['an exclusion that holds a mark', { ...good, exclusions: ['for hire', '[phone]'] }],
    ['more exclusions than a search may have', { ...good, exclusions: phrases(21) }]
  ])('never takes %s', async (_what, output) => {
    await expect(draft(output)).rejects.toThrow(new ClaudeDeclined('Claude gave no usable answer in 3 tries: draft a search'));
  });
});

describe('draftPainPoints', () => {
  const found = ['no builder calls back', 'prices keep changing', 'the garden stays a mess'];
  const pains = (painPoints: unknown, sells: OfferKind = 'service', business: Business | null = null) => {
    standIn.respond(MESSAGES_PATH, () => claudeAnswer({ painPoints }));
    const { logger } = captureLogs();
    return draftPainPoints({ client: claudeClient(logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.writing }, logger, new AbortController().signal, { sells, offer: 'Custom pools, call 512-555-0147', audience: 'Homeowners, ask dave@pools.com', business });
  };
  const many = (count: number) => Array.from({ length: count }, (_, n) => `trouble ${String.fromCharCode(97 + n)}`);

  it('sends the offer, its audience and the business with contact details taken out, and returns the pain points', async () => {
    expect(await pains(found, 'product', { industry: 'Pools', services: 'Gunite pools, call 512-555-0147', rates: '$150 an hour', area: 'Austin', portfolio: [] })).toEqual(found);
    expect(standIn.received().slice(-1).map(claudeRequest)).toMatchObject([{ model: 'claude-sonnet-5-6', system: expect.stringContaining('someone who sells a product'), input: { offer: 'Custom pools, call [phone]', audience: 'Homeowners, ask [email]' }, context: { business: { industry: 'Pools', services: 'Gunite pools, call [phone]', area: 'Austin' } } }]);
  });

  it.each([[2, false], [3, true], [10, true], [11, false]])('of a draft of %i pain points, takes it: %s', async (count, taken) => {
    const drafted = pains(many(count));
    if (taken) expect(await drafted).toEqual(many(count));
    else await expect(drafted).rejects.toBeInstanceOf(ClaudeDeclined);
  });

  it.each([
    ['one twice', [...found, 'No Builder  calls back']],
    ['a mark for what was taken out', [...found, '[name] never calls']],
    ['one longer than a search may have', [...found, 'a'.repeat(201)]],
    ['a blank one', [...found, ' ']],
    ['two in one', [...found, 'pumps fail\npumps leak']]
  ])('never takes a draft with %s', async (_what, output) => {
    await expect(pains(output)).rejects.toBeInstanceOf(ClaudeDeclined);
  });
});
