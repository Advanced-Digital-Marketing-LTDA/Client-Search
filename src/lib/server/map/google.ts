import type { Logger } from 'pino';
import { z } from 'zod';
import { addressOf } from '../../address.js';
import type { businesses } from '../db/schema.js';
import { PROVIDERS } from '../providers/registry.js';
import { envelope, parseItems, postJson, webUrl, type ProviderRequest } from '../search/adapter.js';
import { callProvider, CallRefused } from '../search/http.js';
import { SearchStopped } from '../search/run.js';
import { boxShape, type Box } from './boxes.js';
import { websiteKindOf } from './websites.js';

const { name: NAME } = PROVIDERS.googlemaps;

/** How long one call may take. */
const TIMEOUT_MS = 15_000;
/** How many businesses a page holds at most, which is also the most Google gives. */
export const PAGE_SIZE = 20;

/** What a call to Google Maps is made with. */
export interface GoogleMaps {
  logger: Logger;
  /** The origin of the Places API. */
  endpoint: string;
  apiKey: string;
  signal: AbortSignal;
}

/** A business as its source gives it. */
export type Business = Omit<typeof businesses.$inferInsert, 'id' | 'source' | 'createdAt' | 'fetchedAt'>;

/** One kind of business in one part of the map. */
export interface MapQuery {
  kind: string;
  box: Box;
  /** Whether to list those that are still to open as well. */
  soon?: boolean;
}

/** A page of results, with the token the next one is asked by, or null after the last. */
export interface Page<T> {
  items: T[];
  next: string | null;
}

/** What each call asks for. The credits a call takes hang on its fields, so change both together. */
const ID_FIELDS = 'places.id,nextPageToken';
const PLACE_FIELDS = 'formattedAddress,types,viewport';
const DETAIL_FIELDS = ['id', 'displayName', 'primaryTypeDisplayName', 'formattedAddress', 'internationalPhoneNumber', 'websiteUri', 'rating', 'userRatingCount', 'businessStatus'];
const BUSINESS_FIELDS = [...DETAIL_FIELDS.map(field => `places.${field}`), 'nextPageToken'].join(',');

/** The types of a place on the map that holds others, rather than of a business. */
const AREA_TYPES: ReadonlySet<string> = new Set(['political', 'postal_code', 'colloquial_area']);

const corner = z.object({ latitude: z.number(), longitude: z.number() });
const viewport = z
  .object({ low: corner, high: corner })
  .transform(({ low, high }) => ({ south: low.latitude, west: low.longitude, north: high.latitude, east: high.longitude }))
  .pipe(boxShape);
const area = z.object({ formattedAddress: z.string().min(1), types: z.array(z.string()), viewport });
const placeId = z.object({ id: z.string().min(1) });
/** Google leaves the list out when it finds nothing. */
const answer = z.object({ places: z.array(z.unknown()).default([]), nextPageToken: z.string().min(1).optional() });

const business = placeId
  .extend({
    displayName: z.object({ text: z.string().min(1) }),
    primaryTypeDisplayName: z.object({ text: z.string().min(1) }).optional(),
    formattedAddress: z.string().min(1).optional(),
    internationalPhoneNumber: z.string().min(1).optional(),
    websiteUri: webUrl.transform(address => new URL(address).href).optional(),
    rating: z.number().min(1).max(5).optional(),
    userRatingCount: z.number().int().nonnegative().default(0),
    businessStatus: z.string().optional()
  })
  .transform(({ id, displayName, primaryTypeDisplayName: type, formattedAddress: address = null, internationalPhoneNumber: phone = null, websiteUri: website = null, rating = null, userRatingCount: reviews, businessStatus }): Business => ({
    sourceId: id,
    name: displayName.text,
    category: type?.text ?? null,
    address,
    phone,
    website,
    websiteKind: websiteKindOf(website),
    rating,
    reviews,
    closed: businessStatus === 'CLOSED_TEMPORARILY' || businessStatus === 'CLOSED_PERMANENTLY',
    opening: businessStatus === 'FUTURE_OPENING'
  }));

const authOf = ({ apiKey }: GoogleMaps, fields: string) => ({ 'x-goog-api-key': apiKey, 'x-goog-fieldmask': fields });

/** Sends a call and reads its answer. Throws a SearchStopped, after logging, when Google refuses it, cannot be reached or answers with something else. */
async function ask<T>({ logger, signal }: GoogleMaps, request: ProviderRequest, shape: z.ZodType<T>): Promise<T> {
  try {
    return envelope(NAME, await callProvider(logger, request, { name: NAME, signal, timeoutMs: TIMEOUT_MS }), shape);
  } catch (err) {
    logger.warn({ err, endpoint: request.url.pathname }, 'Google Maps did not answer as it should');
    throw new SearchStopped(NAME, err);
  }
}

const searchText = (maps: GoogleMaps, fields: string, body: Record<string, unknown>) => ask(maps, postJson(new URL('/v1/places:searchText', maps.endpoint).href, authOf(maps, fields), body), answer);

/** Lists one page of the businesses of a kind in a box, as `item` reads each. What does not fit is left out and logged. */
async function pageOf<T>(maps: GoogleMaps, { kind, box, soon = false }: MapQuery, pageToken: string | null, { fields, item }: { fields: string; item: z.ZodType<T> }): Promise<Page<T>> {
  const rectangle = { low: { latitude: box.south, longitude: box.west }, high: { latitude: box.north, longitude: box.east } };
  const { places, nextPageToken: next = null } = await searchText(maps, fields, { textQuery: kind, pageSize: PAGE_SIZE, includePureServiceAreaBusinesses: true, locationRestriction: { rectangle }, ...(soon && { includeFutureOpeningBusinesses: true }), ...(pageToken !== null && { pageToken }) });
  const { items, skipped } = parseItems(places, item);
  if (skipped > 0) maps.logger.warn({ skipped, of: places.length }, 'Businesses that do not fit Google Maps’ documented shape were left out');
  return { items, next };
}

/** One page of the ids of the businesses of a kind in a box, which takes no credits. */
export const idPage = (maps: GoogleMaps, query: MapQuery, pageToken: string | null): Promise<Page<string>> => pageOf(maps, query, pageToken, { fields: ID_FIELDS, item: placeId.transform(({ id }) => id) });

/** One page of the businesses of a kind in a box, which takes `PAGE_CREDITS`. */
export const businessPage = (maps: GoogleMaps, query: MapQuery, pageToken: string | null): Promise<Page<Business>> => pageOf(maps, query, pageToken, { fields: BUSINESS_FIELDS, item: business });

/** Asks for some of what Google Maps knows of a place, by its id there. */
const placeOf = <T>(maps: GoogleMaps, id: string, fields: string, shape: z.ZodType<T>) => ask(maps, { url: new URL(addressOf(['v1', 'places', id]), maps.endpoint), method: 'GET', headers: authOf(maps, fields), body: null }, shape);

/** Whether Google Maps said that it has no such place. */
const isOffMap = (err: unknown): boolean => err instanceof SearchStopped && err.cause instanceof CallRefused && err.cause.status === 404;

/** One business by its id, which takes `LISTING_CREDITS`. Or, after logging, `gone` when it is off the map again and `unreadable` when what Google told in a paid call does not fit. */
export async function businessOf(maps: GoogleMaps, id: string): Promise<Business | 'gone' | 'unreadable'> {
  try {
    const { items: [found = null] } = parseItems([await placeOf(maps, id, DETAIL_FIELDS.join(','), z.unknown())], business);
    if (found !== null) return found;
    maps.logger.warn({ id }, 'A business that does not fit Google Maps’ documented shape was left out');
    return 'unreadable';
  } catch (err) {
    if (!isOffMap(err)) throw err;
    maps.logger.warn({ id, err }, 'A business is off Google Maps again');
    return 'gone';
  }
}

/** Where a place such as a city is on the map and what Google calls it. `unknown`, after logging, when it knows no such place, and `business` when it takes the words for one, which it told in a paid call as well. */
export async function locate(maps: GoogleMaps, place: string): Promise<{ area: string; box: Box } | 'unknown' | 'business'> {
  const { places } = await searchText(maps, ID_FIELDS, { textQuery: place, pageSize: 1 });
  const { items: [first], skipped } = parseItems(places, placeId);
  if (skipped > 0) {
    maps.logger.warn({ place, skipped }, 'Google Maps gave a place without an id');
    throw new SearchStopped(NAME, new Error(`${NAME} answered with a place without an id`));
  }
  if (first === undefined) {
    maps.logger.info({ place }, 'Google Maps does not know the place');
    return 'unknown';
  }
  const { formattedAddress, types, viewport: box } = await placeOf(maps, first.id, PLACE_FIELDS, area);
  if (!types.some(type => AREA_TYPES.has(type))) {
    maps.logger.info({ place, types }, 'Google Maps takes the place for a business');
    return 'business';
  }
  return { area: formattedAddress, box };
}
