import { and, asc, desc, eq, gte, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { listingsAddress } from '../../map.js';
import type { PushMessage } from '../../push-message.js';
import { shortened } from '../../text.js';
import type { Queryable } from '../db/client.js';
import { businesses, mapSearches, mapSightings, mapWatches, notificationBusinesses, notifications, workspaceBusinesses } from '../db/schema.js';
import { oneLine } from '../mail/finds.js';
import { mapUrlOf, searchName } from '../map/leads.js';
import type { AlertChannel } from './record.js';

/** Since when a watch tells of its new listings on each channel: it tells of none that came before. */
const SINCE = { email: mapWatches.emailSince, push: mapWatches.notifySince, telegram: mapWatches.notifySince } as const;

/** The page every message of new listings leads to. */
export const LISTINGS_PATH = listingsAddress({ days: '30', website: 'any', status: 'new', search: '', phone: '', page: 1 });

/** A new listing that is still news to its user on a channel: one they did nothing with, that did not close, and that came since the watch tells of them there. */
const isNews = (channel: AlertChannel) => and(eq(workspaceBusinesses.status, 'new'), eq(businesses.closed, false), gte(workspaceBusinesses.listedAt, SINCE[channel]));
const NEWEST_FIRST = [desc(workspaceBusinesses.listedAt), asc(workspaceBusinesses.businessId)];

/** The new listings a watch saw that no message on a channel told of yet and that also meet `and`, the newest first. */
export async function waitingListings(tx: Queryable, searchId: string, channel: AlertChannel, alsoMeets?: SQL): Promise<string[]> {
  const waiting = await tx
    .select({ businessId: workspaceBusinesses.businessId })
    .from(mapWatches)
    .innerJoin(mapSightings, eq(mapSightings.searchId, mapWatches.searchId))
    .innerJoin(businesses, and(eq(businesses.source, 'google'), eq(businesses.sourceId, mapSightings.sourceId)))
    .innerJoin(workspaceBusinesses, and(eq(workspaceBusinesses.businessId, businesses.id), eq(workspaceBusinesses.workspaceId, mapWatches.workspaceId)))
    .where(
      and(
        eq(mapWatches.searchId, searchId),
        isNews(channel),
        sql`not exists (select 1 from ${notificationBusinesses} where ${notificationBusinesses.workspaceId} = ${workspaceBusinesses.workspaceId} and ${notificationBusinesses.businessId} = ${workspaceBusinesses.businessId} and ${notificationBusinesses.channel} = ${channel})`,
        alsoMeets
      )
    )
    .orderBy(...NEWEST_FIRST);
  return waiting.map(({ businessId }) => businessId);
}

/** A new listing as a message shows it. */
export interface ToldListing extends Pick<typeof businesses.$inferSelect, 'id' | 'name' | 'category' | 'address' | 'phone' | 'website' | 'opening'> {
  mapUrl: string;
}

/** The new listings a recorded message still tells of, the newest first: none once its watch was stopped or tells of none on that channel. */
export async function toldListings(db: Queryable, logger: Logger, notificationId: string, channel: AlertChannel): Promise<ToldListing[]> {
  const { id, name, category, address, phone, website, opening, sourceId } = businesses;
  const told = await db
    .select({ id, name, category, address, phone, website, opening, sourceId })
    .from(notificationBusinesses)
    .innerJoin(notifications, eq(notifications.id, notificationBusinesses.notificationId))
    .innerJoin(mapWatches, eq(mapWatches.searchId, notifications.watchId))
    .innerJoin(workspaceBusinesses, and(eq(workspaceBusinesses.workspaceId, notificationBusinesses.workspaceId), eq(workspaceBusinesses.businessId, notificationBusinesses.businessId)))
    .innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId))
    .where(and(eq(notifications.id, notificationId), isNews(channel)))
    .orderBy(...NEWEST_FIRST);
  logger.debug({ notificationId, channel, listings: told.length }, 'New listings of a message read');
  return told.map(({ sourceId: placeId, ...listing }) => ({ ...listing, mapUrl: mapUrlOf(listing.name, placeId) }));
}

/** A watch as its messages name it. */
export interface Watch {
  id: string;
  name: string;
}
/** The watch of a search, with the key its emails carry in their links, or null once it was stopped. */
export async function watchOf(db: Queryable, logger: Logger, searchId: string): Promise<(Watch & { emailKey: string | null }) | null> {
  const [watch] = await db.select({ id: mapWatches.searchId, emailKey: mapWatches.emailKey, kind: mapSearches.kind, place: mapSearches.place }).from(mapWatches).innerJoin(mapSearches, eq(mapSearches.id, mapWatches.searchId)).where(eq(mapWatches.searchId, searchId));
  logger.debug({ watchId: searchId, found: watch !== undefined }, 'Watch of a message read');
  return watch ? { id: watch.id, emailKey: watch.emailKey, name: searchName(watch) } : null;
}

/** How much of what Google Maps says of a business a message on a phone shows, so it stays within the 4,096 characters Telegram takes and the 4 KB a push service does. */
const LONGEST = { search: 100, name: 100, category: 40, address: 120, phone: 30 } as const;
/** What Google Maps or a user wrote, on one line and at most this long. */
const cut = (text: string, longest: number) => shortened(oneLine(text), longest);
/** How many businesses a notification names, and how many a Telegram message lists. */
const NAMED = 3;
const LISTED = 5;

/** What kind of business it is, and whether it is still to open. */
export const kindOf = ({ category, opening }: Pick<ToldListing, 'category' | 'opening'>): string[] => [...(category === null ? [] : [category]), ...(opening ? ['not open yet'] : [])];
const shortKind = ({ category, opening }: ToldListing) => kindOf({ category: category && cut(category, LONGEST.category), opening });

/** The notification of a watch's new listings, the newest first. */
export function listingsPush(tag: string, { name }: Watch, told: readonly ToldListing[]): PushMessage {
  const watch = cut(name, LONGEST.search);
  const names = told.slice(0, NAMED).map(listing => cut(listing.name, LONGEST.name));
  const more = told.length - names.length;
  if (told.length === 1) return { title: names[0]!, body: ['New listing', ...shortKind(told[0]!), watch].join(' · '), path: LISTINGS_PATH, tag };
  const rest = more > 0 ? ` and ${more} more` : '';
  return { title: `${told.length} new listings: ${watch}`, body: names.join(', ') + rest, path: LISTINGS_PATH, tag };
}

/** One business in a Telegram message, a line for each thing known of it. */
const lineOf = (listing: ToldListing): string => {
  const { name, address, phone } = listing;
  return [cut(name, LONGEST.name), shortKind(listing).join(' · '), address && cut(address, LONGEST.address), phone && cut(phone, LONGEST.phone)].filter(Boolean).join('\n');
};

/** The Telegram message of a watch's new listings, the newest first, as plain text. */
export function listingsText(origin: string, { name }: Watch, told: readonly ToldListing[]): string {
  const more = told.length - LISTED;
  const lead = told.length === 1 ? 'New listing' : `${told.length} new listings`;
  const rest = more > 0 ? `The other ${more}` : 'All your new listings';
  return [`${lead}: ${cut(name, LONGEST.search)}`, ...told.slice(0, LISTED).map(lineOf), `${rest}: ${new URL(LISTINGS_PATH, origin).href}`].join('\n\n');
}
