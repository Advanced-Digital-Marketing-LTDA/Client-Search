import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { homepageOf, leadsAway, MOST_TYPED, typedHomepages } from './addresses.js';

describe('the web addresses a user types', () => {
  it('are read with or without https://, one on a line, once each, without what comes after a ? or #', () => {
    expect(typedHomepages(' joes.example.com \n\nhttps://Joes.example.com/#top\nhttp://ann.example.org/home?from=ad\n')).toEqual({ homepages: ['https://joes.example.com/', 'http://ann.example.org/home'] });
  });

  it.each([
    ['nothing', ' \n ', 'Type at least one web address.'],
    ['a word', 'joes', '“joes” is not a web address.'],
    ['a sentence', 'my old site', '“my old site” is not a web address.'],
    ['an IP address', '192.168.0.1', '“192.168.0.1” is not a web address.'],
    ['another protocol', 'ftp://joes.example.com', '“ftp://joes.example.com” is not a web address.'],
    ['a script', 'javascript:alert(1)', '“javascript:alert(1)” is not a web address.'],
    ['a name and password', 'https://joe:secret@joes.example.com', '“https://joe:secret@joes.example.com” holds more than a web address.'],
    ['a port', 'joes.example.com:8080', '“joes.example.com:8080” holds more than a web address.'],
    ['a social page', 'facebook.com/joes', '“facebook.com/joes” is a page on another site, not a website of its own.'],
    ['a searched platform', 'www.reddit.com/r/joes', '“www.reddit.com/r/joes” is a page on another site, not a website of its own.'],
    ['a very long one', `joes.example.com/${'a'.repeat(500)}`, 'Use web addresses of 500 characters or fewer.']
  ])('are turned down for %s', (_what, text, problem) => {
    expect(typedHomepages(`ok.example.com\n${text}`.replace(/^ok\.example\.com\n(?=\s*$)/, ''))).toEqual({ problem });
  });

  it('are at most so many at once', () => {
    const lines = (count: number) => Array.from({ length: count }, (_, at) => `site${at}.example.com`).join('\n');
    expect(typedHomepages(lines(MOST_TYPED))).toMatchObject({ homepages: { length: MOST_TYPED } });
    expect(typedHomepages(lines(MOST_TYPED + 1))).toEqual({ problem: 'Type at most 50 web addresses at once.' });
  });

  it('come out as homepages that read the same again, whatever is typed', async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(fc.webUrl({ withQueryParameters: true, withFragments: true }), fc.string(), fc.domain()), { minLength: 1, maxLength: 4 }), typed => {
        const read = typedHomepages(typed.join('\n'));
        if ('problem' in read) return;
        expect(new Set(read.homepages).size).toBe(read.homepages.length);
        for (const homepage of read.homepages) {
          expect(homepage).toMatch(/^https?:\/\/[^/?#@:]+\/[^?#]*$/);
          expect(homepageOf(homepage)).toBe(homepage);
          expect(leadsAway(homepage)).toBe(false);
        }
        expect(typedHomepages(read.homepages.join('\n'))).toEqual(read);
      })
    );
  });
});
