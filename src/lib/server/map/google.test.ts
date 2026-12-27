import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SearchStopped } from '../search/run.js';
import { captureLogs } from '../testing/log-capture.js';
import { DETAILS_PATH, FIELDS, placeAnswer, SEARCH_PATH } from '../testing/google-maps.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { businessOf, businessPage, idPage, locate, type GoogleMaps } from './google.js';

let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
});
afterAll(() => outside.close());

const AUSTIN = { south: 30, west: -98, north: 31, east: -97 };
const client = (logs = captureLogs()): GoogleMaps => ({ logger: logs.logger, endpoint: outside.origin, apiKey: 'maps-key', signal: new AbortController().signal });
const last = () => outside.received().at(-1)!;
const query = { kind: 'plumbers', box: AUSTIN };
const RECTANGLE = { rectangle: { low: { latitude: 30, longitude: -98 }, high: { latitude: 31, longitude: -97 } } };

describe('locate', () => {
  const details = (body: unknown) => outside.answer(`${DETAILS_PATH}austin`, { body });
  const austin = { formattedAddress: 'Austin, TX, USA', types: ['locality', 'political'], viewport: RECTANGLE.rectangle };
  const found = (...ids: string[]) => outside.answer(SEARCH_PATH, { body: ids.length > 0 ? { places: ids.map(id => ({ id })) } : {} });

  it('finds the box and the name of a place', async () => {
    found('austin');
    details(austin);
    expect(await locate(client(), 'Austin, TX')).toEqual({ area: 'Austin, TX, USA', box: AUSTIN });
    const [search, detail] = outside.received().slice(-2);
    expect(JSON.parse(search!.body)).toEqual({ textQuery: 'Austin, TX', pageSize: 1 });
    expect([search!.method, search!.headers['x-goog-api-key'], search!.headers['x-goog-fieldmask']]).toEqual(['POST', 'maps-key', FIELDS.ids]);
    expect([detail!.method, detail!.headers['x-goog-api-key'], detail!.headers['x-goog-fieldmask'], detail!.body]).toEqual(['GET', 'maps-key', FIELDS.place, '']);
  });
  it.each([['postal_code'], ['colloquial_area'], ['political']])('takes a %s for a place', async type => {
    found('austin');
    details({ ...austin, types: [type] });
    expect(await locate(client(), '78701')).toMatchObject({ box: AUSTIN });
  });
  it('tells words Google Maps does not know from those it knows as a business', async () => {
    found();
    expect(await locate(client(), 'Nowhere')).toBe('unknown');
    found('austin');
    details({ ...austin, types: ['plumber', 'point_of_interest'] });
    expect(await locate(client(), 'Joe’s Plumbing')).toBe('business');
  });
  it('fails on a place without an id, rather than say there is none', async () => {
    const logs = captureLogs();
    outside.answer(SEARCH_PATH, { body: { places: [{ id: 7 }] } });
    await expect(locate(client(logs), 'Austin')).rejects.toThrow('Google Maps answered with a place without an id');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, place: 'Austin', skipped: 1 }));
  });
  it('asks for a place by its id, whatever is in it', async () => {
    found('a/b?c');
    outside.answer(`${DETAILS_PATH}a%2Fb%3Fc`, { body: austin });
    expect(await locate(client(), 'Austin, TX')).toMatchObject({ box: AUSTIN });
  });
  it.each([
    ['not on Earth', [91, 0], [92, 1]],
    ['upside down', [31, -98], [30, -97]],
    ['without height', [30, -98], [30, -97]],
    ['without width', [30, -98], [31, -98]]
  ])('fails on a place whose box is %s', async (_what, [south, west], [north, east]) => {
    found('austin');
    details({ ...austin, viewport: { low: { latitude: south, longitude: west }, high: { latitude: north, longitude: east } } });
    await expect(locate(client(), 'Austin')).rejects.toThrow('Google Maps answered with a body that does not fit its documented shape');
  });
});

describe('idPage', () => {
  it('lists those that are still to open only when asked to', async () => {
    for (const soon of [undefined, false, true]) {
      outside.answer(SEARCH_PATH, { body: {} });
      await idPage(client(), { ...query, soon }, null);
      expect((JSON.parse(last().body) as Record<string, unknown>).includeFutureOpeningBusinesses).toBe(soon || undefined);
    }
  });
  it('asks for the ids alone and gives the next page’s token', async () => {
    outside.answer(SEARCH_PATH, { body: { places: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'next' } });
    expect(await idPage(client(), query, null)).toEqual({ items: ['a', 'b'], next: 'next' });
    expect(JSON.parse(last().body)).toEqual({ textQuery: 'plumbers', pageSize: 20, includePureServiceAreaBusinesses: true, locationRestriction: RECTANGLE });
    expect(last().headers['x-goog-fieldmask']).toBe(FIELDS.ids);
    outside.answer(SEARCH_PATH, { body: {} });
    expect(await idPage(client(), query, 'next')).toEqual({ items: [], next: null });
    expect(JSON.parse(last().body)).toMatchObject({ pageToken: 'next' });
  });
  it('stops, saying whether it is the key, when Google refuses', async () => {
    outside.answer(SEARCH_PATH, { status: 403, body: 'secret words' });
    const refused = await idPage(client(), query, null).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(SearchStopped);
    expect(refused).toMatchObject({ provider: 'Google Maps', keyRefused: true, message: 'Google Maps answered 403' });
    outside.answer(SEARCH_PATH, { status: 503 });
    await expect(idPage(client(), query, null)).rejects.toMatchObject({ keyRefused: false });
  });
});

describe('businessPage', () => {
  it('reads what a business is called, where it is and how it stands', async () => {
    outside.answer(SEARCH_PATH, {
      body: {
        places: [
          placeAnswer('a', { websiteUri: 'https://Joe.example', rating: 4.5, userRatingCount: 12 }),
          { id: 'b', displayName: { text: 'Ann’s' } },
          placeAnswer('c', { businessStatus: 'CLOSED_PERMANENTLY', websiteUri: 'https://www.facebook.com/c' }),
          placeAnswer('d', { businessStatus: 'CLOSED_TEMPORARILY' }),
          placeAnswer('e', { businessStatus: 'FUTURE_OPENING' })
        ]
      }
    });
    const { items, next } = await businessPage(client(), query, null);
    expect(next).toBeNull();
    expect(items.slice(0, 2)).toEqual([
      { sourceId: 'a', name: 'Business a', category: 'Plumber', address: '1 a St, Austin, TX', phone: '+1 512-555-0100', website: 'https://joe.example/', websiteKind: 'own', rating: 4.5, reviews: 12, closed: false, opening: false },
      { sourceId: 'b', name: 'Ann’s', category: null, address: null, phone: null, website: null, websiteKind: 'none', rating: null, reviews: 0, closed: false, opening: false }
    ]);
    expect(items.map(({ websiteKind, closed }) => [websiteKind, closed])).toEqual([['own', false], ['none', false], ['page', true], ['none', true], ['none', false]]);
    expect(last().headers['x-goog-fieldmask']).toBe(FIELDS.businesses);
  });
  it('leaves out and counts what does not fit', async () => {
    const logs = captureLogs();
    outside.answer(SEARCH_PATH, { body: { places: [{ id: 'nameless' }, placeAnswer('good'), placeAnswer('odd', { websiteUri: 'javascript:alert(1)' }), placeAnswer('less', { userRatingCount: -1 })] } });
    expect((await businessPage(client(logs), query, null)).items.map(({ sourceId }) => sourceId)).toEqual(['good']);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ skipped: 3, msg: 'Businesses that do not fit Google Maps’ documented shape were left out' }));
  });
  it('fails on an answer that is no list', async () => {
    outside.answer(SEARCH_PATH, { body: { places: 'none' } });
    await expect(businessPage(client(), query, null)).rejects.toThrow('does not fit its documented shape');
  });
});

describe('businessOf', () => {
  it('reads one business by its id, whatever is in it', async () => {
    outside.answer(`${DETAILS_PATH}a%2Fb`, { body: placeAnswer('a/b', { businessStatus: 'FUTURE_OPENING' }) });
    expect(await businessOf(client(), 'a/b')).toMatchObject({ sourceId: 'a/b', name: 'Business a/b', phone: '+1 512-555-0100', opening: true, closed: false });
    expect([last().method, last().headers['x-goog-fieldmask'], last().headers['x-goog-api-key']]).toEqual(['GET', FIELDS.business, 'maps-key']);
  });

  it('gives none for one that is off the map or does not fit, and logs which', async () => {
    const logs = captureLogs();
    outside.answer(`${DETAILS_PATH}gone`, { status: 404 });
    expect(await businessOf(client(logs), 'gone')).toBe('gone');
    outside.answer(`${DETAILS_PATH}odd`, { body: { id: 'odd' } });
    expect(await businessOf(client(logs), 'odd')).toBe('unreadable');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, id: 'gone' }));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, id: 'odd' }));
  });

  it.each([[403], [429], [500]])('fails when Google answers %i', async status => {
    outside.answer(`${DETAILS_PATH}x`, { status });
    await expect(businessOf(client(), 'x')).rejects.toThrow(SearchStopped);
  });
});
