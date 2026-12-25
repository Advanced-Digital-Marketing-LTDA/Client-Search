/** What a search may sell: people hire for a service and buy a product, so they are found by different words and judged differently. */
export const OFFER_KINDS = ['service', 'product'] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];
/** What a new search sells until its user picks, and what every search sold before there was a choice. */
export const DEFAULT_OFFER_KIND: OfferKind = 'service';

/** How a search's user charges: once for each job or sale, every month, or every month after a build they do for free. */
export const CHARGE_KINDS = ['job', 'monthly', 'free_build'] as const;
export type ChargeKind = (typeof CHARGE_KINDS)[number];
/** How a new search charges until its user picks, and how a search saved before there was a choice is judged. */
export const DEFAULT_CHARGE_KIND: ChargeKind = 'job';
