import type { Logger } from 'pino';
import { z } from 'zod';
import { unique } from '../../search/phrases.js';
import { googlePage, PRISMCRAWL, type GoogleResult, type PrismCrawl } from '../search/providers/prismcrawl.js';
import { companiesIn, companyIn, onInstagram, type InstagramCompany } from './profiles.js';

/** The most words for a kind of company one search looks for. */
export const MOST_WORDS = 8;
/** The most pages read for each word: Google shows no more to someone not signed in. */
export const MOST_PAGES = 3;

/** A word for a kind of company, such as "estamparia". */
export const companyWord = z.string().trim().min(1).max(80);
export const companyPlace = z.string().trim().min(1).max(120);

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

/** Reads a query's pages into `results` until Google has no more or `MOST_PAGES` are read. Returns whether Google has more. */
async function readPages(provider: PrismCrawl, ask: { query: string; country: string }, results: GoogleResult[], started: () => void): Promise<boolean> {
  for (let page = 0; page < MOST_PAGES; page += 1) {
    started();
    const read = await googlePage(provider, { ...ask, page });
    // Google can give a redirect of its own in place of a page's link. When every link is one, nothing can be read from them.
    if (read.results.length > 0 && !read.results.some(({ url }) => onInstagram(url))) throw new Error(`${PRISMCRAWL} gave no link to Instagram among ${read.results.length} results`);
    results.push(...read.results);
    if (!read.more) return false;
  }
  return true;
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
 * Finds companies on Instagram through Google's results, each account once. Instagram itself is never opened. Throws,
 * after logging, when the search is not valid, and when any page cannot be read, so part of a search never passes for all of it.
 */
export async function findCompanies(provider: PrismCrawl, input: CompanySearch): Promise<CompaniesFound> {
  const { logger } = provider;
  const { words, place, country } = validSearch(logger, input);
  const results: GoogleResult[] = [];
  let calls = 0;
  let cut = 0;
  try {
    for (const word of words) {
      const more = await readPages(provider, { query: `site:instagram.com ${word} ${place}`, country }, results, () => (calls += 1));
      if (more) cut += 1;
    }
  } catch (err) {
    logger.warn({ words: words.length, callsStarted: calls, err }, 'Instagram search stopped');
    throw err;
  }
  if (cut > 0) logger.info({ words: words.length, cut, pages: MOST_PAGES }, 'Google has more results for some words than are read');
  const companies = companiesIn(results);
  const offSite = results.filter(({ url }) => !onInstagram(url)).length;
  if (offSite > 0) logger.warn({ offSite, results: results.length }, 'Instagram search results left out: their links are not on Instagram');
  const unnamed = results.filter(result => companyIn(result) === null).length;
  logger.debug({ words: words.length, calls, results: results.length, companies: companies.length, unnamed }, 'Instagram companies found');
  return { companies, calls };
}
