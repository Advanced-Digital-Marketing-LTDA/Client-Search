import { count } from '../../text.js';
import { kindOf, LISTINGS_PATH, type ToldListing, type Watch } from '../alerts/listings.js';
import { alertLinks, EMAILED_FINDS, letter, oneLine, short } from './finds.js';
import type { Mail } from './mailer.js';
import { escapeHtml } from './messages.js';

const NO_WEBSITE = 'No website on Google Maps';

/** What Google Maps says a business is, where it is and how to call it, a line for each thing known of it. */
const knownOf = (listing: ToldListing): string[] => [kindOf(listing).join(' · '), listing.address, listing.phone].flatMap(line => (line ? [oneLine(line)] : []));

/** A new listing as the text of an email has it, a line for each thing known of it. */
const textOf = (listing: ToldListing): string => {
  const { name, website, mapUrl } = listing;
  return [oneLine(name), ...knownOf(listing), website === null ? NO_WEBSITE : `Website: ${website}`, `On Google Maps: ${mapUrl}`].join('\n');
};

/** A new listing as the page of an email has it. */
const htmlOf = (listing: ToldListing): string => {
  const { name, website, mapUrl } = listing;
  const known = knownOf(listing).map(line => `<br>${escapeHtml(line)}`);
  const site = website === null ? NO_WEBSITE : `<a href="${escapeHtml(website)}">Open the website</a>`;
  return `<p><strong><a href="${escapeHtml(mapUrl)}">${escapeHtml(oneLine(name))}</a></strong>${known.join('')}<br>${site}</p>`;
};

/** The email of a watch's new listings, the newest first: all of them up to `EMAILED_FINDS`, then how many more the app lists. */
export function listingsMessage({ to, origin, watch }: { to: string; origin: string; watch: Watch & { emailKey: string } }, told: readonly ToldListing[]): Mail {
  const listed = told.slice(0, EMAILED_FINDS);
  const more = told.length - listed.length;
  const [first] = told;
  if (!first) throw new Error('An email of new listings needs at least one');
  const name = oneLine(watch.name);
  const one = told.length === 1;
  const news = one ? 'a new listing on Google Maps.' : `${count(told.length)} new listings on Google Maps, the newest first.`;
  return letter({
    to,
    subject: one ? `New listing: ${short(first.name)}` : `${count(told.length)} new listings: ${short(name)}`,
    opening: [`Your map search “${name}” has ${news}`],
    entries: listed.map(listing => ({ text: textOf(listing), html: htmlOf(listing) })),
    list: { label: more > 0 ? `See the other ${count(more)} in ClientSearch` : 'See all your new listings in ClientSearch', href: new URL(LISTINGS_PATH, origin).href },
    links: alertLinks(origin, watch.emailKey, 'Stop the emails of this map search')
  });
}
