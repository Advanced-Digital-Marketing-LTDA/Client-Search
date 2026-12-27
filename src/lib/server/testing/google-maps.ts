import type { Box } from '../map/boxes.js';
import type { Received, SearchStandIn } from './search-stand-in.js';

export const SEARCH_PATH = '/v1/places:searchText';
export const DETAILS_PATH = '/v1/places/';

/** The fields each kind of call must ask for, no more and no less: the credits it takes hang on them. */
export const FIELDS = {
  ids: 'places.id,nextPageToken',
  place: 'formattedAddress,types,viewport',
  businesses: 'places.id,places.displayName,places.primaryTypeDisplayName,places.formattedAddress,places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus,nextPageToken',
  business: 'id,displayName,primaryTypeDisplayName,formattedAddress,internationalPhoneNumber,websiteUri,rating,userRatingCount,businessStatus'
};

/** A business as Google Maps answers it. */
export const placeAnswer = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  displayName: { text: `Business ${id}`, languageCode: 'en' },
  primaryTypeDisplayName: { text: 'Plumber', languageCode: 'en' },
  formattedAddress: `1 ${id} St, Austin, TX`,
  internationalPhoneNumber: '+1 512-555-0100',
  businessStatus: 'OPERATIONAL',
  ...fields
});

/** A business on a stand-in map: where it is and what its answer holds beyond the usual. */
export interface Listed {
  id: string;
  lat: number;
  lng: number;
  /** The one kind of business it is listed for. It is listed for every kind without one. */
  kind?: string;
  fields?: Record<string, unknown>;
}

const PAGE = 20;
const MOST = 60;

interface Rectangle {
  low: { latitude: number; longitude: number };
  high: { latitude: number; longitude: number };
}

interface Asked {
  textQuery: string;
  pageToken?: string;
  includeFutureOpeningBusinesses?: boolean;
  locationRestriction?: { rectangle: Rectangle };
}

/** Whether a business is in the rectangle a search is for. */
const isIn = ({ low, high }: Rectangle, { lat, lng }: Listed): boolean => lat >= low.latitude && lat <= high.latitude && lng >= low.longitude && lng <= high.longitude;

/** The businesses on a map that a search is for, as many as Google Maps gives for one. */
function foundOn(map: readonly Listed[], { textQuery, includeFutureOpeningBusinesses: soon = false }: Asked, rectangle: Rectangle): Listed[] {
  const isKind = ({ kind = textQuery }: Listed) => kind === textQuery;
  const isShown = ({ fields }: Listed) => soon || fields?.businessStatus !== 'FUTURE_OPENING';
  return map.filter(business => isIn(rectangle, business) && isKind(business) && isShown(business)).slice(0, MOST);
}

/** The page of the found businesses that a token is for, and the token of the next one when there is one. */
function pageOf(found: readonly Listed[], token = '0') {
  const until = Number(token) + PAGE;
  return { page: found.slice(Number(token), until), next: until < found.length ? { nextPageToken: String(until) } : {} };
}

/**
 * Answers as Google Maps does for a map with one city, `Austin, TX`, on `box`, and these businesses in it: at most 60 for
 * one search, 20 on a page. `asked` counts its calls: those for ids alone, those for pages of businesses and those for one.
 */
export function answerAsGoogleMaps(outside: SearchStandIn, box: Box, listed: () => readonly Listed[]) {
  const asked = { ids: 0, businesses: 0, details: 0 };
  outside.respond(`${DETAILS_PATH}austin`, () => ({ body: { formattedAddress: 'Austin, TX, USA', types: ['locality', 'political'], viewport: { low: { latitude: box.south, longitude: box.west }, high: { latitude: box.north, longitude: box.east } } } }));
  outside.respond(SEARCH_PATH, ({ body, headers }: Received) => {
    const search = JSON.parse(body) as Asked;
    if (search.locationRestriction === undefined) return { body: search.textQuery.startsWith('Austin') ? { places: [{ id: 'austin' }] } : {} };
    const { page, next } = pageOf(foundOn(listed(), search, search.locationRestriction.rectangle), search.pageToken);
    const detailed = headers['x-goog-fieldmask'] === FIELDS.businesses;
    for (const { id, fields } of page) {
      outside.respond(`${DETAILS_PATH}${id}`, request => {
        asked.details += 1;
        return request.headers['x-goog-fieldmask'] === FIELDS.business ? { body: placeAnswer(id, fields) } : { status: 400, body: 'Asked for other fields' };
      });
    }
    asked[detailed ? 'businesses' : 'ids'] += 1;
    return { body: { places: page.map(({ id, fields }) => (detailed ? placeAnswer(id, fields) : { id })), ...next } };
  });
  return asked;
}
