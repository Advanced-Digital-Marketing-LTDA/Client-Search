import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PAGE_HOSTS, websiteKindOf } from './websites.js';

describe('websiteKindOf', () => {
  it.each([
    [null, 'none'],
    ['https://www.facebook.com/myda.salon', 'page'],
    ['http://m.facebook.com/x', 'page'],
    ['https://linktr.ee/salon', 'page'],
    ['https://salon.square.site/', 'own'],
    ['https://notfacebook.com/', 'own'],
    ['https://facebook.com.evil.example/', 'own'],
    ['https://grapevinesalons.com/', 'own'],
    ['https://www.facebook.com./salon', 'page'],
    ['HTTPS://WWW.INSTAGRAM.COM/salon', 'page']
  ] as const)('%s is %s', (website, kind) => expect(websiteKindOf(website)).toBe(kind));

  it('takes any address on a listed host or under it for a page, and no other', async () => {
    const label = fc.stringMatching(/^[a-z]{1,10}$/);
    await fc.assert(
      fc.property(fc.constantFrom(...PAGE_HOSTS), label, label, (host, sub, path) => {
        expect(websiteKindOf(`https://${sub}.${host}/${path}`)).toBe('page');
        expect(websiteKindOf(`https://${sub}${host}/${path}`)).toBe('own');
      })
    );
  });
});
