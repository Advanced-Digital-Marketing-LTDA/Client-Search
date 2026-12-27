import type { Answer, SearchStandIn } from './search-stand-in.js';

/** The path of Google's results at the stand-in for PrismCrawl. */
export const RESULTS_PATH = '/prismcrawl/v1/google/search';

/** What PrismCrawl is asked. */
export interface AskedResults {
  query: string;
  start: number;
  gl: string;
}

/** A page of Google's results as PrismCrawl answers it. */
export const resultsAnswer = (results: readonly { url: string; title: string; snippet: string }[], more = false): Answer => ({ body: { success: true, data: { format: 'json', content: { results, has_next_page: more } } } });

/** Answers as PrismCrawl does, with what `answer` makes of each call. */
export const answerAsPrismCrawl = (outside: SearchStandIn, answer: (asked: AskedResults) => Answer) => outside.respond(RESULTS_PATH, ({ body }) => answer(JSON.parse(body) as AskedResults));
