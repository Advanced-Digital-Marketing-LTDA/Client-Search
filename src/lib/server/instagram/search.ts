import type { Logger } from 'pino';
import { z } from 'zod';
import { unique } from '../../search/phrases.js';
import { AnswerUnusable } from '../search/http.js';
import { googlePage, PRISMCRAWL, type GooglePage, type GoogleResult } from '../search/providers/prismcrawl.js';
import { MOST_WORDS, readWords, type PageKind, type PatientPrismCrawl, type WordsFound } from '../search/words.js';
import { companiesIn, companyIn, onInstagram, type InstagramCompany } from './profiles.js';

/** The longest word for a kind of company and the longest place, in characters. */
export const LONGEST_WORD = 80;
export const LONGEST_PLACE = 120;
/** A word for a kind of company, such as "estamparia". */
export const companyWord = z.string().trim().min(1).max(LONGEST_WORD);
export const companyPlace = z.string().trim().min(1).max(LONGEST_PLACE);

/** What a search looks for: the words for a kind of company, the place they are in and the two-letter code of its country. */
const companySearch = z.object({
  words: z.array(companyWord).min(1).max(MOST_WORDS).refine(unique, { message: 'repeats a word' }),
  place: companyPlace,
  country: z.string().regex(/^[a-z]{2}$/i, 'must be a two-letter country code').toLowerCase()
});
export type CompanySearch = z.input<typeof companySearch>;

/** The companies a search found, and how much of Google's results it read. */
export type CompaniesFound = Omit<WordsFound<GoogleResult>, 'results'> & { companies: InstagramCompany[] };

/** Google can give a redirect of its own in place of a page's link. When every link is one, nothing can be read from them. */
function refuseRedirects(results: readonly GoogleResult[]): void {
  if (results.length > 0 && !results.some(({ url }) => onInstagram(url))) throw new AnswerUnusable(`${PRISMCRAWL} gave no link to Instagram among ${results.length} results`);
}

/** The pages of a word on Instagram, numbered from 0. */
const PAGES: PageKind<Omit<GooglePage, 'page'>, GoogleResult, number> = {
  name: 'Instagram search',
  first: 0,
  read: async (provider, ask, page) => {
    const { results, more } = await googlePage(provider, { ...ask, page });
    return { results, next: more ? page + 1 : null };
  },
  refuse: refuseRedirects
};

/** What a search looks for, once it is valid. Throws, after logging, when it is not. */
function validSearch(logger: Logger, input: CompanySearch): z.output<typeof companySearch> {
  const parsed = companySearch.safeParse(input);
  if (parsed.success) return parsed.data;
  const reason = z.prettifyError(parsed.error);
  logger.warn({ reason }, 'Instagram search refused');
  throw new Error(`Instagram search refused: ${reason}`);
}

/**
 * Finds companies on Instagram through Google's results, each account once, looking for every word at the same time.
 * Instagram itself is never opened. Tells how many words were not all read, so part of a search never passes for all of it.
 * Throws, after logging, when the search is not valid, and a WordsStopped when the key is refused or no result could be read.
 */
export async function findCompanies(provider: PatientPrismCrawl, input: CompanySearch): Promise<CompaniesFound> {
  const { logger } = provider;
  const { words, place, country } = validSearch(logger, input);
  const { results, ...read } = await readWords(provider, PAGES, words.map(word => ({ query: `site:instagram.com ${word} ${place}`, country })));
  const companies = companiesIn(results);
  const offSite = results.filter(({ url }) => !onInstagram(url)).length;
  if (offSite > 0) logger.warn({ offSite, results: results.length }, 'Instagram search results left out: their links are not on Instagram');
  const unnamed = results.filter(result => companyIn(result) === null).length;
  logger.debug({ words: words.length, ...read, results: results.length, companies: companies.length, unnamed }, 'Instagram companies found');
  return { companies, ...read };
}
