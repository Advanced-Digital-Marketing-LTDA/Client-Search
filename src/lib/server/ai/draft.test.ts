import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MOST_PHRASES } from '../runner/searches.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { claudeClient, ClaudeDeclined } from './claude.js';
import { draftSearch, FEWEST_DRAFTED } from './draft.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const phrases = (count: number) => Array.from({ length: count }, (_, n) => `looking for builder ${String.fromCharCode(97 + n)}`);
const good = { phrases: phrases(FEWEST_DRAFTED), exclusions: ['for hire', 'I offer'] };
const draft = (output: unknown, offer = 'Custom pools') => {
  standIn.respond(MESSAGES_PATH, () => claudeAnswer(output));
  const { logger } = captureLogs();
  return draftSearch(claudeClient(logger, standIn.origin, 'sk-ant-1'), logger, new AbortController().signal, offer);
};

describe('draftSearch', () => {
  it('sends the offer with contact details taken out, and returns the phrases and exclusions', async () => {
    expect(await draft(good, 'Custom pools in Austin, call 512-555-0147')).toEqual(good);
    const asked = claudeRequest(standIn.received().at(-1)!);
    expect(asked).toMatchObject({ model: 'claude-sonnet-5-6', input: { offer: 'Custom pools in Austin, call [phone]' } });
  });

  it('takes a draft with as many phrases as a search may have, and none with more or too few', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: MOST_PHRASES + 3 }), async count => {
        const drafted = draft({ ...good, phrases: phrases(count) });
        if (count >= FEWEST_DRAFTED && count <= MOST_PHRASES) expect((await drafted).phrases).toHaveLength(count);
        else await expect(drafted).rejects.toBeInstanceOf(ClaudeDeclined);
      }),
      { numRuns: 20, examples: [[FEWEST_DRAFTED - 1], [MOST_PHRASES], [MOST_PHRASES + 1]] }
    );
  });

  it.each([
    ['a phrase it repeats in other letters', { ...good, phrases: [...good.phrases.slice(1), 'LOOKING  for builder b'] }],
    ['a phrase with no word', { ...good, phrases: [...good.phrases, '!!!'] }],
    ['a phrase that holds a mark', { ...good, phrases: [...good.phrases, 'looking for [name]'] }],
    ['no exclusions', { ...good, exclusions: [] }],
    ['an exclusion it repeats', { ...good, exclusions: ['for hire', 'For Hire'] }],
    ['an exclusion that holds a mark', { ...good, exclusions: ['[phone]'] }],
    ['more exclusions than a search may have', { ...good, exclusions: phrases(21) }]
  ])('never takes %s', async (_what, output) => {
    await expect(draft(output)).rejects.toBeInstanceOf(ClaudeDeclined);
  });
});
