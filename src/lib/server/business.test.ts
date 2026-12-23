import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { businessForm, PORTFOLIO_LIMIT } from './business.js';

const typed = { industry: 'Pools', services: 'Gunite pools', rates: '', area: '', portfolio: '' };
const errorsOf = (overrides: Partial<typeof typed>) => {
  const read = businessForm.safeParse({ ...typed, ...overrides });
  return read.success ? null : read.error.issues.map(issue => [issue.path[0], issue.message]);
};
const links = (count: number) => Array.from({ length: count }, (_, n) => `https://pools.example/${n}`);

describe('businessForm', () => {
  it('trims each field, takes one left empty as none, and reads each different link once, in order', () => {
    expect(businessForm.parse({ industry: ' Pools ', services: ' Gunite pools ', rates: ' $150 an hour ', area: '  ', portfolio: ' https://b.example/x \r\n\n https://a.example \nhttps://b.example/x' })).toEqual({
      industry: 'Pools',
      services: 'Gunite pools',
      rates: '$150 an hour',
      area: null,
      portfolio: ['https://b.example/x', 'https://a.example']
    });
    expect(businessForm.parse(typed)).toEqual({ industry: 'Pools', services: 'Gunite pools', rates: null, area: null, portfolio: [] });
  });

  it.each([
    ['industry', 100],
    ['services', 500],
    ['rates', 200],
    ['area', 200]
  ])('takes %s of at most %i characters', (field, most) => {
    expect(errorsOf({ [field]: 'a'.repeat(most) })).toBeNull();
    expect(errorsOf({ [field]: 'a'.repeat(most + 1) })).toEqual([[field, `Use ${most} characters or fewer.`]]);
  });

  it('needs an industry and services', () => {
    expect(errorsOf({ industry: ' ', services: '' })).toEqual([['industry', 'Name your industry.'], ['services', 'Say what services you offer.']]);
  });

  it('takes at most 10 links, each of at most 500 characters', () => {
    expect(errorsOf({ portfolio: links(PORTFOLIO_LIMIT).join('\n') })).toBeNull();
    expect(errorsOf({ portfolio: links(PORTFOLIO_LIMIT + 1).join('\n') })).toEqual([['portfolio', 'Add 10 links or fewer.']]);
    const long = (length: number) => 'https://pools.example/'.padEnd(length, 'a');
    expect(errorsOf({ portfolio: long(500) })).toBeNull();
    expect(errorsOf({ portfolio: long(501) })).toEqual([['portfolio', 'Use 500 characters or fewer for each link.']]);
  });

  it.each(['pools.example/work', 'javascript:alert(1)', 'ftp://pools.example', 'https://joe:secret@pools.example', 'https://joe@pools.example', 'https://:secret@pools.example', 'https://pools', 'my work', 'https://a.example/x https://b.example/y', 'https://a.example/my work'])('refuses %j as a link', link => {
    expect(errorsOf({ portfolio: `https://pools.example\n${link}` })).toEqual([['portfolio', 'Write each link in full on its own line, such as https://example.com/work.']]);
  });

  it('keeps every web address as it was typed', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.webUrl({ withQueryParameters: true, withFragments: true }), { maxLength: PORTFOLIO_LIMIT }), urls => {
        expect(businessForm.parse({ ...typed, portfolio: urls.join('\n') }).portfolio).toEqual(urls);
      })
    );
  });
});
