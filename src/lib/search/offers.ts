/** What a search may sell: people hire for a service and buy a product, so they are found by different words and judged differently. */
export const OFFER_KINDS = ['service', 'product'] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];
/** What a new search sells until its user picks, and what every search sold before there was a choice. */
export const DEFAULT_OFFER_KIND: OfferKind = 'service';
