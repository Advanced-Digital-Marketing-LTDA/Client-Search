import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { z } from 'zod';
import { unique } from '../../search/phrases.js';
import { CallRefused, CallUnanswered } from '../search/http.js';
import { refusesKey, SearchStopped } from '../search/run.js';
import { googlePage, PRISMCRAWL, type GooglePage, type GoogleResult, type PrismCrawl } from '../search/providers/prismcrawl.js';
import { companiesIn, companyIn, onInstagram, type InstagramCompany } from './profiles.js';
import { together } from '../together.js';

/** The most words for a kind of company one search looks for. */
export const MOST_WORDS = 8;
/** The most pages read for each word: Google shows no more to someone not signed in. */
export const MOST_PAGES = 3;
/** How often a word asks again for a page PrismCrawl did not answer with. */
export const MOST_RETRIES = 1;

/** How long a search waits for PrismCrawl. */
export interface Patience {
  /** For one page. */
  timeoutMs: number;
  /** Before a page is asked for again, so a short outage can pass. */
  retryWaitMs: number;
  /** For all its pages. What is not read by then is left out. */
  readingMs: number;
}
/** Many pages take 15 to 30 seconds. The reading ends early enough for Claude's check to fit in the 5 minutes of the run's job. */
export const PATIENCE: Patience = { timeoutMs: 60_000, retryWaitMs: 2_000, readingMs: 180_000 };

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
  /** Pages PrismCrawl gave. */
  calls: number;
  /** Pages of those whose results can be used. */
  used: number;
  /** Words whose results were not all read, since a page of them failed or could not be used. */
  unread: number;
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

/** Whether a call that failed so may well be answered when it is made again. */
const passes = (err: unknown) => err instanceof CallUnanswered || (err instanceof CallRefused && err.status >= 500);

/** PrismCrawl, and how long to wait for it. */
export type PatientPrismCrawl = PrismCrawl & Patience;

/** What a word looks for: the query, and the two-letter code of the country it is searched from. */
type Ask = Omit<GooglePage, 'page'>;

/** Reads a word's pages, asking again for those PrismCrawl did not answer with, `MOST_RETRIES` times for the whole word. */
function pageReader(provider: PatientPrismCrawl, ask: Ask): (page: number) => ReturnType<typeof googlePage> {
  let retries = 0;
  return async page => {
    for (;;) {
      try {
        return await googlePage(provider, { ...ask, page });
      } catch (err) {
        provider.signal.throwIfAborted();
        if (!passes(err) || retries === MOST_RETRIES) throw err;
        retries += 1;
        provider.logger.info({ page, retries, err }, 'Page of Google’s results asked for again');
        await sleep(provider.retryWaitMs, undefined, { signal: provider.signal });
      }
    }
  };
}

/** What was read of a word: its results, on how many pages, whether Google has more, and why its other pages were not read, when they were not. */
interface WordRead {
  results: GoogleResult[];
  used: number;
  more: boolean;
  failure?: unknown;
}

/** Google can give a redirect of its own in place of a page's link. When every link is one, nothing can be read from them. */
function refuseRedirects(results: readonly GoogleResult[]): void {
  if (results.length > 0 && !results.some(({ url }) => onInstagram(url))) throw new Error(`${PRISMCRAWL} gave no link to Instagram among ${results.length} results`);
}

/** A word's pages, until Google has no more or `MOST_PAGES` are read. */
async function* pagesOf(provider: PatientPrismCrawl, ask: Ask) {
  const readPage = pageReader(provider, ask);
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const read = await readPage(page);
    yield read;
    if (!read.more) return;
  }
}

/** The results on a word's pages, up to one that cannot be read, also since `late` ended the reading. Throws when the key is refused or the search is told to stop, since every other word ends there too. */
async function readWord(provider: PatientPrismCrawl, late: AbortSignal, ask: Ask, wasRead: () => void): Promise<WordRead> {
  const word: WordRead = { results: [], used: 0, more: false };
  try {
    for await (const { results, more } of pagesOf({ ...provider, signal: AbortSignal.any([provider.signal, late]) }, ask)) {
      wasRead();
      refuseRedirects(results);
      word.results.push(...results);
      word.used += 1;
      word.more = more;
    }
    return word;
  } catch (err) {
    provider.signal.throwIfAborted();
    if (refusesKey(err)) throw err;
    provider.logger.warn({ page: word.used, results: word.results.length, err }, 'Google’s results for a word not all read');
    return { ...word, more: false, failure: err };
  }
}

/** Reads every word at the same time. Throws, after logging, an InstagramStopped when the key is refused, the search is told to stop or no result could be read. */
async function readWords(provider: PatientPrismCrawl, { words, place, country }: z.output<typeof companySearch>): Promise<{ read: WordRead[]; calls: number }> {
  const { logger } = provider;
  const late = AbortSignal.timeout(provider.readingMs);
  let calls = 0;
  // The log names a word by its place in the search, since its text is the user's own.
  const numbered = words.map((word, at) => ({ query: `site:instagram.com ${word} ${place}`, logger: logger.child({ word: at }) }));
  try {
    const read = await together(logger, provider.signal, numbered, ({ query, logger }, signal) => readWord({ ...provider, logger, signal }, late, { query, country }, () => (calls += 1)));
    const failed = read.find(({ failure }) => failure !== undefined);
    if (failed && read.every(({ results }) => results.length === 0)) throw failed.failure;
    return { read, calls };
  } catch (err) {
    logger.warn({ words: words.length, calls, err }, 'Instagram search stopped');
    throw new InstagramStopped(err, calls);
  }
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
 * Instagram itself is never opened. Tells how many words were not all read, so part of a search never passes for all of it.
 * Throws, after logging, when the search is not valid, and an InstagramStopped when the key is refused or no result could be read.
 */
export async function findCompanies(provider: PatientPrismCrawl, input: CompanySearch): Promise<CompaniesFound> {
  const { logger } = provider;
  const search = validSearch(logger, input);
  const words = search.words.length;
  const { read, calls } = await readWords(provider, search);
  const results = read.flatMap(word => word.results);
  const used = read.reduce((sum, word) => sum + word.used, 0);
  const unread = read.filter(({ failure }) => failure !== undefined).length;
  const cut = read.filter(({ more }) => more).length;
  if (cut > 0) logger.info({ words, cut, pages: MOST_PAGES }, 'Google has more results for some words than are read');
  const companies = companiesIn(results);
  const offSite = results.filter(({ url }) => !onInstagram(url)).length;
  if (offSite > 0) logger.warn({ offSite, results: results.length }, 'Instagram search results left out: their links are not on Instagram');
  const unnamed = results.filter(result => companyIn(result) === null).length;
  logger.debug({ words, calls, used, results: results.length, companies: companies.length, unnamed, unread }, 'Instagram companies found');
  return { companies, calls, used, unread };
}
