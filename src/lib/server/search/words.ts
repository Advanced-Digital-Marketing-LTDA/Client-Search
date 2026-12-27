import { setTimeout as sleep } from 'node:timers/promises';
import { together } from '../together.js';
import { AnswerUnusable, CallRefused, CallUnanswered, Unsearchable } from './http.js';
import { PRISMCRAWL, type PrismCrawl } from './providers/prismcrawl.js';
import { refusesKey, SearchStopped } from './run.js';

/** The most words one search looks for. */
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

/** PrismCrawl, and how long to wait for it. */
export type PatientPrismCrawl = PrismCrawl & Patience;

/** A page of a word's results, and where its next page starts, or null when Google has no more. */
export interface WordPage<Result, From> {
  results: Result[];
  next: From | null;
}

/** How the pages of one kind of search are read. */
export interface PageKind<Ask, Result, From> {
  /** What the logs call the search. */
  name: string;
  /** Where a word's first page starts. */
  first: From;
  read: (provider: PrismCrawl, ask: Ask, from: From) => Promise<WordPage<Result, From>>;
  /** Throws when a page that was read cannot be used. */
  refuse?: (results: readonly Result[]) => void;
}

/** What was read of a word: its results, on how many pages, whether Google has more, and why its other pages were not read, when they were not. */
export interface WordRead<Result> {
  results: Result[];
  used: number;
  more: boolean;
  failure?: unknown;
}

/** A search of words stopped, after `calls` pages of results were read. */
export class WordsStopped extends SearchStopped {
  constructor(
    cause: unknown,
    readonly calls: number
  ) {
    super(PRISMCRAWL, cause);
  }
}

/** Whether a call that failed so may well be answered when it is made again. */
const passes = (err: unknown) => err instanceof CallUnanswered || (err instanceof CallRefused && err.status >= 500);

/** Whether a word failed because of what its provider did, or since `late` ended the reading, so the others may still be read. Anything else is a fault of ours. */
const failsAlone = (err: unknown, late: AbortSignal) =>
  [CallUnanswered, CallRefused, AnswerUnusable, Unsearchable].some(kind => err instanceof kind) || (late.aborted && err instanceof Error && [err, err.cause].includes(late.reason));

/** Reads a word's pages, asking again for those PrismCrawl did not answer with, `MOST_RETRIES` times for the whole word. */
function pageReader<Ask, Result, From>(provider: PatientPrismCrawl, kind: PageKind<Ask, Result, From>, ask: Ask) {
  let retries = 0;
  return async (page: number, from: From): Promise<WordPage<Result, From>> => {
    for (;;) {
      try {
        return await kind.read(provider, ask, from);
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

/** A word's pages, until Google has no more or `MOST_PAGES` are read. */
async function* pagesOf<Ask, Result, From>(provider: PatientPrismCrawl, kind: PageKind<Ask, Result, From>, ask: Ask) {
  const readPage = pageReader(provider, kind, ask);
  let from = kind.first;
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const read = await readPage(page, from);
    yield read;
    if (read.next === null) return;
    from = read.next;
  }
}

/** A word to look for, at its place in the search. */
interface Word<Ask> {
  ask: Ask;
  /** Ends the reading once it took too long. */
  late: AbortSignal;
  wasRead: () => void;
}

/** The results on a word's pages, up to one that cannot be read, also since `late` ended the reading. Throws when the key is refused, the search is told to stop or our own code breaks, since the whole search ends there. */
async function readWord<Ask, Result, From>(provider: PatientPrismCrawl, kind: PageKind<Ask, Result, From>, { ask, late, wasRead }: Word<Ask>): Promise<WordRead<Result>> {
  const word: WordRead<Result> = { results: [], used: 0, more: false };
  try {
    for await (const { results, next } of pagesOf({ ...provider, signal: AbortSignal.any([provider.signal, late]) }, kind, ask)) {
      wasRead();
      kind.refuse?.(results);
      word.results.push(...results);
      word.used += 1;
      word.more = next !== null;
    }
    return word;
  } catch (err) {
    provider.signal.throwIfAborted();
    if (refusesKey(err) || !failsAlone(err, late)) throw err;
    provider.logger.warn({ page: word.used, results: word.results.length, err }, 'Google’s results for a word not all read');
    return { ...word, more: false, failure: err };
  }
}

/** What was read of every word of a search. */
export interface WordsFound<Result> {
  results: Result[];
  /** Pages PrismCrawl gave. */
  calls: number;
  /** Pages of those whose results can be used. */
  used: number;
  /** Words with a page that failed or could not be used. One that Google has more pages for than are read is not among them. */
  unread: number;
}

/** What was read of every word, at the same time, with the pages PrismCrawl gave. Throws, after logging, a WordsStopped as `readWords` does. */
async function readEach<Ask, Result, From>(provider: PatientPrismCrawl, kind: PageKind<Ask, Result, From>, asks: readonly Ask[]): Promise<{ read: WordRead<Result>[]; calls: number }> {
  const { logger } = provider;
  const late = AbortSignal.timeout(provider.readingMs);
  let calls = 0;
  const wasRead = () => (calls += 1);
  // The log names a word by its place in the search, since its text is the user's own.
  const numbered = asks.map((ask, at) => ({ ask, logger: logger.child({ word: at }) }));
  try {
    const read = await together(logger, provider.signal, numbered, ({ ask, logger }, signal) => readWord({ ...provider, logger, signal }, kind, { ask, late, wasRead }));
    const failed = read.find(({ failure }) => failure !== undefined);
    if (failed && read.every(({ results }) => results.length === 0)) throw failed.failure;
    return { read, calls };
  } catch (err) {
    logger.warn({ words: asks.length, calls, err }, `${kind.name} stopped`);
    throw new WordsStopped(err, calls);
  }
}

/**
 * Reads what Google shows for every word of a search at the same time, up to `MOST_PAGES` pages each. Tells how many words have a page of those that could not be read, so
 * part of a search never passes for all of it. Throws, after logging, a WordsStopped when the key is refused, the search is told to stop, our own code breaks or no result could be read.
 */
export async function readWords<Ask, Result, From>(provider: PatientPrismCrawl, kind: PageKind<Ask, Result, From>, asks: readonly Ask[]): Promise<WordsFound<Result>> {
  const { read, calls } = await readEach(provider, kind, asks);
  const cut = read.filter(({ more }) => more).length;
  if (cut > 0) provider.logger.info({ words: asks.length, cut, pages: MOST_PAGES }, 'Google has more results for some words than are read');
  return { results: read.flatMap(word => word.results), calls, used: read.reduce((sum, word) => sum + word.used, 0), unread: read.filter(({ failure }) => failure !== undefined).length };
}
