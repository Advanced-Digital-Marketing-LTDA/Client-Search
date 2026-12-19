import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeUrl, urlHash } from './url.js';

describe('normalizeUrl', () => {
  it('writes the same post the same way whatever the scheme, www., case, fragment, login or trailing slash', () => {
    const forms = [
      'https://www.reddit.com/r/webdev/comments/abc/need_a_site/',
      'http://reddit.com/r/webdev/comments/abc/need_a_site',
      'HTTPS://WWW.Reddit.com/r/webdev/comments/abc/need_a_site//#comments',
      'https://someone@reddit.com/r/webdev/comments/abc/need_a_site/',
      '  https://reddit.com:443/r/webdev/comments/abc/need_a_site  '
    ];
    expect(new Set(forms.map(normalizeUrl))).toEqual(new Set(['https://reddit.com/r/webdev/comments/abc/need_a_site']));
  });

  it('drops tracking parameters and orders the rest by name, keeping repeated names in their order', () => {
    expect(normalizeUrl('https://x.com/a/status/1?utm_source=feed&UTM_Medium=x&s=20&fbclid=1&gclid=2&dclid=3&msclkid=4&igshid=5&mc_cid=6&mc_eid=7&ref_src=8&ref_url=9&si=10&b=2&a=3&b=1')).toBe(
      'https://x.com/a/status/1?a=3&b=2&b=1&s=20'
    );
  });

  it('reads port 443 on an http link as the https default, so normalizing twice gives the same link', () => {
    expect(normalizeUrl('http://example.com:443/x')).toBe('https://example.com/x');
    expect(normalizeUrl('http://example.com:80/x')).toBe('https://example.com/x');
    expect(normalizeUrl('http://example.com:8080/x')).toBe('https://example.com:8080/x');
  });

  it('drops tracking parameters whatever their case, and writes percent escapes in the path in upper case', () => {
    expect(normalizeUrl('https://example.com/caf%c3%a9/x?FBCLID=1&Si=2&UTM_SOURCE=3&q=%c3%a9')).toBe('https://example.com/caf%C3%A9/x?q=%C3%A9');
    expect(normalizeUrl('https://example.com/caf%C3%A9/x')).toBe('https://example.com/caf%C3%A9/x');
    expect(normalizeUrl('https://example.com/a%2fb%3a')).toBe('https://example.com/a%2Fb%3A');
  });

  it('keeps a port that is not the default, the path case and a bare root', () => {
    expect(normalizeUrl('https://forum.example:8443/Thread/42/')).toBe('https://forum.example:8443/Thread/42');
    expect(normalizeUrl('https://www.example.org')).toBe('https://example.org/');
    expect(normalizeUrl('https://example.org///')).toBe('https://example.org/');
    expect(normalizeUrl('https://wwwexample.org/www.page')).toBe('https://wwwexample.org/www.page');
    expect(normalizeUrl('https://m.www.example.org/x')).toBe('https://m.www.example.org/x');
  });

  it('refuses what is not an http or https link to a named host', () => {
    for (const value of ['', 'reddit.com/r/webdev', '@someone', 'ftp://example.org/file', 'mailto:a@example.org', 'javascript:alert(1)', 'https://', 'file:///etc/passwd']) {
      expect(normalizeUrl(value)).toBeUndefined();
    }
  });

  it('handles a path of many slashes in linear time', () => {
    const slashes = '/'.repeat(200_000);
    expect(normalizeUrl(`https://example.com${slashes}a${slashes}`)).toBe(`https://example.com${slashes}a`);
  }, 2000);

  it('is stable: normalizing a normalized link changes nothing, and no tracking parameter or fragment survives', async () => {
    const param = fc.tuple(fc.constantFrom('utm_source', 'utm_campaign', 'fbclid', 'gclid', 'si', 'q', 'page', 'id', 'ref'), fc.string({ maxLength: 8 }));
    await fc.assert(
      fc.asyncProperty(fc.webUrl({ withFragments: true, withQueryParameters: true, authoritySettings: { withPort: true }, validSchemes: ['http', 'https'] }), fc.array(param, { maxLength: 6 }), async (base, extra) => {
        const url = new URL(base);
        for (const [name, value] of extra) url.searchParams.append(name, value);
        const once = normalizeUrl(url.href);
        expect(once).toBeDefined();
        expect(normalizeUrl(once!)).toBe(once);
        const parsed = new URL(once!);
        expect(parsed.protocol).toBe('https:');
        expect(parsed.hash).toBe('');
        expect([...parsed.searchParams.keys()].filter(name => name.startsWith('utm_') || ['fbclid', 'gclid', 'si'].includes(name))).toEqual([]);
      })
    );
  });
});

describe('normalizeUrl on variants of one link', () => {
  it('gives the same link for www., an upper-case host, http, a fragment, tracking parameters, reordered parameters and a trailing slash', async () => {
    const segment = fc.stringMatching(/^[a-z0-9-]{1,10}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.domain(),
        fc.array(segment, { minLength: 1, maxLength: 4 }),
        fc.uniqueArray(fc.tuple(fc.stringMatching(/^[a-z]{1,6}$/), segment), { selector: ([name]) => name, maxLength: 4 }),
        async (domain, path, params) => {
          fc.pre(!domain.startsWith('www.'));
          const query = (pairs: [string, string][]) => (pairs.length === 0 ? '' : `?${new URLSearchParams(pairs)}`);
          const plain = `https://${domain}/${path.join('/')}${query(params)}`;
          const tracked: [string, string][] = [...params.toReversed(), ['utm_source', 'x'], ['FBCLID', 'y']];
          const variant = `http://www.${domain.toUpperCase()}/${path.join('/')}/${query(tracked)}#section`;
          expect(normalizeUrl(variant)).toBe(normalizeUrl(plain));
        }
      )
    );
  });
});

describe('urlHash', () => {
  it('is the SHA-256 hex digest of the normalized link', () => {
    expect(urlHash('https://reddit.com/r/webdev')).toBe('34fe186bb5434afcdc8bef25007a2dd905071f35d510317208c2f40c2ce2a18f');
  });
});
