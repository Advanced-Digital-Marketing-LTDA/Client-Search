import type { Logger } from 'pino';
import { z } from 'zod';
import { unique } from '../../search/phrases.js';
import { SearchStopped } from '../search/run.js';
import { googlePage, PRISMCRAWL, type GoogleResult, type PrismCrawl } from '../search/providers/prismcrawl.js';
import { companiesIn, companyIn, onInstagram, type InstagramCompany } from './profiles.js';
import { together } from '../together.js';

/** The most words for a kind of company one search looks for. */
export const MOST_WORDS = 8;
/** The most pages read for each word: Google shows no more to someone not signed in. */
export const MOST_PAGES = 3;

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

export interface CompaniesFound {
  companies: InstagramCompany[];
  /** Pages of results read. */
  calls: number;
}

/** A search of Instagram stopped, after `calls` pages of results were read. */
export class InstagramStopped extends SearchStopped {
  constructor(
    cause: unknown,
    readonly calls: number
  ) {
    super(PRISMCRAWL, cause);
  }
}

/** The results on a query's pages, until Google has no more or `MOST_PAGES` are read, and whether Google has more. */
async function readPages(provider: PrismCrawl, ask: { query: string; country: string }, wasRead: () => void): Promise<{ results: GoogleResult[]; more: boolean }> {
  const results: GoogleResult[] = [];
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const read = await googlePage(provider, { ...ask, page });
    wasRead();
    // Google can give a redirect of its own in place of a page's link. When every link is one, nothing can be read from them.
    if (read.results.length > 0 && !read.results.some(({ url }) => onInstagram(url))) throw new Error(`${PRISMCRAWL} gave no link to Instagram among ${read.results.length} results`);
    results.push(...read.results);
    if (!read.more) return { results, more: false };
  }
  return { results, more: true };
}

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
 * Instagram itself is never opened. Throws, after logging, when the search is not valid, and an InstagramStopped when any page
 * cannot be read, so part of a search never passes for all of it.
 */
export async function findCompanies(provider: PrismCrawl, input: CompanySearch): Promise<CompaniesFound> {
  const { logger } = provider;
  const { words, place, country } = validSearch(logger, input);
  let results: GoogleResult[];
  let calls = 0;
  let cut = 0;
  try {
    const read = await together(logger, provider.signal, words, (word, signal) => readPages({ ...provider, signal }, { query: `site:instagram.com ${word} ${place}`, country }, () => (calls += 1)));
    results = read.flatMap(({ results }) => results);
    cut = read.filter(({ more }) => more).length;
  } catch (err) {
    logger.warn({ words: words.length, calls, err }, 'Instagram search stopped');
    throw new InstagramStopped(err, calls);
  }
  if (cut > 0) logger.info({ words: words.length, cut, pages: MOST_PAGES }, 'Google has more results for some words than are read');
  const companies = companiesIn(results);
  const offSite = results.filter(({ url }) => !onInstagram(url)).length;
  if (offSite > 0) logger.warn({ offSite, results: results.length }, 'Instagram search results left out: their links are not on Instagram');
  const unnamed = results.filter(result => companyIn(result) === null).length;
  logger.debug({ words: words.length, calls, results: results.length, companies: companies.length, unnamed }, 'Instagram companies found');
  return { companies, calls };
}
