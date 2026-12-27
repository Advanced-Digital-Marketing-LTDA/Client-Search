import { createHash } from 'node:crypto';
import { normalPhrase } from '../../search/phrases.js';
import { jobsPage, type JobAd, type JobsPage } from '../search/providers/prismcrawl.js';
import { readWords, type PageKind, type PatientPrismCrawl, type WordsFound } from '../search/words.js';

/** An ad on Google Jobs, and the key it is known by when it is found again. */
export type FoundAd = JobAd & { key: string };

/** The openings a search found, and how much of Google Jobs it read. */
export type AdsFound = Omit<WordsFound<JobAd>, 'results'> & { ads: FoundAd[] };

/** What an ad is known by. Its employer, title and place stay when another site posts it, and its link does not. */
export const keyOf = ({ company, title, location }: Pick<JobAd, 'company' | 'title' | 'location'>): string => createHash('sha256').update(JSON.stringify([company, title, location ?? ''].map(normalPhrase))).digest('hex');

/** The pages of one search of Google Jobs, each asked for with what the one before gave. */
const PAGES: PageKind<Omit<JobsPage, 'token'>, JobAd, string | null> = { name: 'Job search', first: null, read: (provider, ask, token) => jobsPage(provider, { ...ask, token }) };

/**
 * Finds the ads Google Jobs shows for every search in and around a place, each ad once. Tells how many searches were not all
 * read, so part never passes for all of it. Throws, after logging, a WordsStopped when the key is refused or nothing could be read.
 */
export async function findAds(provider: PatientPrismCrawl, { searches, place, country }: { searches: readonly string[]; place: string; country: string }): Promise<AdsFound> {
  const { results, ...read } = await readWords(provider, PAGES, searches.map(query => ({ query, place, country })));
  const known = new Map<string, FoundAd>();
  for (const ad of results) {
    const key = keyOf(ad);
    if (!known.has(key)) known.set(key, { ...ad, key });
  }
  provider.logger.debug({ searches: searches.length, ...read, results: results.length, ads: known.size }, 'Job ads found');
  return { ads: [...known.values()], ...read };
}
