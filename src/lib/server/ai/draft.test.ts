import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, rulesMistold } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import type { ChargeKind, OfferKind } from '../../search/offers.js';
import type { Minimum } from '../../search/budgets.js';
import type { Business } from '../business.js';
import { claudeClient, ClaudeDeclined } from './claude.js';
import { draftSearch, type Tried } from './draft.js';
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
  sells?: OfferKind;
  charges?: ChargeKind;
  minBudgets?: Minimum[];
  business?: Business | null;
  tried?: Tried | null;
}
const draft = (output: unknown, { offer = 'Custom pools', sells = 'service', charges = 'job', minBudgets = [], business = null, tried = null }: Asked = {}) => {
  standIn.respond(MESSAGES_PATH, () => claudeAnswer(output));
  const { logger } = captureLogs();
  return draftSearch({ client: claudeClient(logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.writing }, logger, new AbortController().signal, { offer, sells, charges, minBudgets }, business, tried);
};

describe('draftSearch', () => {
  it('sends the offer with contact details taken out, and returns the phrases and exclusions', async () => {
    expect(await draft(good, { offer: 'Custom pools in Austin, call 512-555-0147' })).toEqual(good);
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked).toMatchObject({ model: 'claude-sonnet-5-6', output_config: { effort: 'low' }, input: { offer: 'Custom pools in Austin, call [phone]' }, context: { business: null, tried: null } });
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
    const [job, monthly, freeBuild, minimum] = [await toldFor({}), await toldFor({ charges: 'monthly' }), await toldFor({ charges: 'free_build' }), await toldFor({ minBudgets: [{ amount: 50, unit: 'design' }] })];
    expect(job).not.toMatch(/month|cheap/);
    expect(monthly).toMatch(/ongoing help/);
    expect(freeBuild).toMatch(/instead of upfront/);
    expect(minimum).toMatch(/turns down low budgets[^.]*"cheap"/);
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
