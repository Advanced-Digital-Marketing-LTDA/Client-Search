import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { credential, domainsOf, envelope, operatorQuery, parseItems, postJson, publishedField, publishedOf, webUrl, type ProviderCall } from './adapter.js';

const window = { kind: 'recency', value: 'day' } as const;
const call = (filters: ProviderCall['filters'], exclusions: string[] = []): ProviderCall => ({ text: 'need a pool builder', language: null, exclusions, filters, window });

describe('operatorQuery', () => {
  it('adds one site, or several joined with OR, and never the phrases to leave out, which a reply on a buyer’s page may hold', () => {
    expect(operatorQuery(call([]), true)).toBe('need a pool builder');
    expect(operatorQuery(call([{ domain: 'reddit.com', path: null }]), true)).toBe('need a pool builder site:reddit.com');
    expect(operatorQuery(call([{ domain: 'facebook.com', path: '/groups/' }]), true)).toBe('need a pool builder site:facebook.com/groups/');
    expect(operatorQuery(call([{ domain: 'facebook.com', path: '/groups/' }]), false)).toBe('need a pool builder site:facebook.com');
    expect(operatorQuery(call([{ domain: 'quora.com', path: null }, { domain: 'indiehackers.com', path: null }], ['for hire', 'my agency']), true)).toBe(
      'need a pool builder (site:quora.com OR site:indiehackers.com)'
    );
  });
});

describe('domainsOf', () => {
  it('gives each domain once, without paths', () => {
    expect(domainsOf(call([{ domain: 'linkedin.com', path: '/posts/' }, { domain: 'linkedin.com', path: '/feed/update/' }, { domain: 'x.com', path: null }]))).toEqual(['linkedin.com', 'x.com']);
  });
});

describe('postJson', () => {
  it('posts the body as JSON with the auth headers', () => {
    expect(postJson('https://api.example.com/search', { authorization: 'Bearer k' }, { query: 'q' })).toEqual({
      url: new URL('https://api.example.com/search'),
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k' },
      body: '{"query":"q"}'
    });
  });
});

describe('credential', () => {
  it('reads a field and refuses a missing one', () => {
    expect(credential({ apiKey: 'value' }, 'apiKey')).toBe('value');
    expect(() => credential({ apiKey: 'value' }, 'zone')).toThrow('The key has no zone');
  });
});

describe('parseItems', () => {
  it('keeps the items that fit and counts the rest', () => {
    expect(parseItems([{ a: 1 }, { a: 'no' }, null, { a: 2 }], z.object({ a: z.number() }))).toEqual({ items: [{ a: 1 }, { a: 2 }], skipped: 2 });
  });
});

describe('envelope', () => {
  it('returns a fitting body and names what does not fit', () => {
    expect(envelope('Tavily', { results: [] }, z.object({ results: z.array(z.unknown()) }))).toEqual({ results: [] });
    expect(() => envelope('Tavily', { error: 'quota' }, z.object({ results: z.array(z.unknown()) }))).toThrow(expect.objectContaining({ cause: expect.any(z.ZodError) }));
    expect(() => envelope('Tavily', { error: 'quota' }, z.object({ results: z.array(z.unknown()) }))).toThrow(/^Tavily answered with a body that does not fit its documented shape: ✖ Invalid input: expected array, received undefined\n {2}→ at results$/);
  });
});

describe('publishedOf', () => {
  it('reads a day, a date and time with or without a zone, and an HTTP date', () => {
    expect(publishedOf('2026-12-20')).toEqual({ at: new Date('2026-12-20T00:00:00Z'), precision: 'day' });
    expect(publishedOf('2024-02-29')).toEqual({ at: new Date('2024-02-29T00:00:00Z'), precision: 'day' });
    expect(publishedOf('2026-12-20T23:59:59+14:00')).toEqual({ at: new Date('2026-12-20T09:59:59Z'), precision: 'time' });
    expect(publishedOf('2026-12-20T12:00:00-09:59')).toEqual({ at: new Date('2026-12-20T21:59:00Z'), precision: 'time' });
    expect(publishedOf('2026-12-20T14:03:22')).toEqual({ at: new Date('2026-12-20T14:03:22Z'), precision: 'time' });
    expect(publishedOf('2026-12-20T14:03:22.250Z')).toEqual({ at: new Date('2026-12-20T14:03:22.250Z'), precision: 'time' });
    expect(publishedOf('2026-12-20T14:03:22-03:00')).toEqual({ at: new Date('2026-12-20T17:03:22Z'), precision: 'time' });
    expect(publishedOf('2026-12-20T14:03:22+05:30')).toEqual({ at: new Date('2026-12-20T08:33:22Z'), precision: 'time' });
    expect(publishedOf('2026-12-20 14:03:22 +00:00')).toEqual({ at: new Date('2026-12-20T14:03:22Z'), precision: 'time' });
    expect(publishedOf('Sun, 20 Dec 2026 14:03:22 GMT')).toEqual({ at: new Date('2026-12-20T14:03:22Z'), precision: 'time' });
  });

  it('refuses anything else, and a day that does not exist', () => {
    for (const text of ['', 'yesterday', '2 hours ago', '20/12/2026', '2026-12-20T14:03', 'x2026-12-20', '2026-12-20x', '2026-13-40', '2026-12-20T25:00:00Z', 'Sun, 20 Dec 2026 14:03:22 GMTx', 'xSun, 20 Dec 2026 14:03:22 GMT', 'Sun, 40 Foo 2026 14:03:22 GMT', '2026-02-30', '2025-02-29', '2026-04-31', '2026-02-30T10:00:00Z', '2026-12-20T14:03:22+99:99', '2026-12-20T14:03:22+24:00', '2026-12-20T14:03:22+05:60', '2026-12-20T14:03:22+14:01', '2026-12-20T14:03:22 +0300', '2026-12-20T14:03:22 X', '2026-12-20T24:00:00Z', '2026-12-20T23:60:00Z', 'Mon, 30 Feb 2026 14:03:22 GMT', 'Sun, 20 Dec 2026 14:03:22 GMT+0000'])
      expect([text, publishedOf(text)]).toEqual([text, null]);
  });

  it('reads back any time written as ISO 8601', async () => {
    await fc.assert(
      fc.property(fc.date({ min: new Date('1990-01-01'), max: new Date('2100-01-01'), noInvalidDate: true }), at => {
        expect(publishedOf(at.toISOString())).toEqual({ at, precision: 'time' });
        expect(publishedOf(at.toUTCString())).toEqual({ at: new Date(Math.floor(at.getTime() / 1000) * 1000), precision: 'time' });
      })
    );
  });
});

describe('publishedField', () => {
  it('reads null and missing as no date, and makes the item malformed for a value that is not a date', () => {
    const item = z.object({ date: publishedField });
    expect(item.parse({ date: null })).toEqual({ date: null });
    expect(item.parse({})).toEqual({ date: null });
    expect(item.parse({ date: '2026-12-20' })).toEqual({ date: { at: new Date('2026-12-20T00:00:00Z'), precision: 'day' } });
    expect(item.safeParse({ date: 'soon' }).error?.issues).toMatchObject([{ code: 'custom', message: 'not a date: soon', path: ['date'] }]);
  });
});

describe('webUrl', () => {
  it('takes http and https links only', () => {
    expect(webUrl.safeParse('https://example.com/a').success).toBe(true);
    expect(webUrl.safeParse('http://example.com/a').success).toBe(true);
    for (const link of ['javascript:alert(1)', 'ftp://example.com/', 'example.com', 'httpsx://example.com/']) expect([link, webUrl.safeParse(link).success]).toEqual([link, false]);
  });
});
