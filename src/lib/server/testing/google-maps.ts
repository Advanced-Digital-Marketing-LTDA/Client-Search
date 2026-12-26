import type { Box } from '../map/boxes.js';
import type { Received, SearchStandIn } from './search-stand-in.js';

export const SEARCH_PATH = '/v1/places:searchText';
export const DETAILS_PATH = '/v1/places/';

/** The fields each kind of call must ask for, no more and no less: the credits it takes hang on them. */
export const FIELDS = {
  ids: 'places.id,nextPageToken',
  place: 'formattedAddress,types,viewport',
  businesses: 'places.id,places.displayName,places.primaryTypeDisplayName,places.formattedAddress,places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus,nextPageToken'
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
  locationRestriction?: { rectangle: Rectangle };
}

/** Whether a business is in the rectangle a search is for. */
const isIn = ({ low, high }: Rectangle, { lat, lng }: Listed): boolean => lat >= low.latitude && lat <= high.latitude && lng >= low.longitude && lng <= high.longitude;

/**
 * Answers as Google Maps does for a map with one city, `Austin, TX`, on `box`, and these businesses in it: at most 60 for
 * one search, 20 on a page. `asked` counts its calls: those for ids alone and those for businesses.
 */
export function answerAsGoogleMaps(outside: SearchStandIn, box: Box, listed: () => readonly Listed[]) {
  const asked = { ids: 0, businesses: 0 };
  outside.respond(`${DETAILS_PATH}austin`, () => ({ body: { formattedAddress: 'Austin, TX, USA', types: ['locality', 'political'], viewport: { low: { latitude: box.south, longitude: box.west }, high: { latitude: box.north, longitude: box.east } } } }));
  outside.respond(SEARCH_PATH, ({ body, headers }: Received) => {
    const { textQuery, pageToken, locationRestriction } = JSON.parse(body) as Asked;
    if (locationRestriction === undefined) return { body: textQuery.startsWith('Austin') ? { places: [{ id: 'austin' }] } : {} };
    const { rectangle } = locationRestriction;
    const here = listed().filter(business => isIn(rectangle, business)).slice(0, MOST);
    const from = Number(pageToken ?? 0);
    const page = here.slice(from, from + PAGE);
    const next = from + PAGE < here.length ? { nextPageToken: String(from + PAGE) } : {};
    const detailed = headers['x-goog-fieldmask'] === FIELDS.businesses;
    asked[detailed ? 'businesses' : 'ids'] += 1;
    return { body: { places: page.map(({ id, fields }) => (detailed ? placeAnswer(id, fields) : { id })), ...next } };
  });
  return asked;
}
