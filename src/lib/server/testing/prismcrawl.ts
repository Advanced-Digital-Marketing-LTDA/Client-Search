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

/** The path of Google Jobs at the stand-in for PrismCrawl. */
export const JOBS_PATH = '/prismcrawl/v1/google/jobs';

/** What PrismCrawl is asked of Google Jobs. */
export interface AskedJobs {
  query: string;
  location: string;
  country: string;
  next_page_token?: string;
}

/** An ad as PrismCrawl gives it, for a freelance web designer at a dental clinic in Austin unless told otherwise. */
export const jobAd = (over: Partial<Record<string, unknown>> = {}) => ({
  title: 'Freelance web designer',
  company: 'Bright Dental',
  location: 'Austin, TX',
  details: ['3 days ago', 'Contractor'],
  description: 'We need a new website.',
  apply_options: [{ title: 'LinkedIn', url: 'https://www.linkedin.com/jobs/view/1' }],
  source: 'via LinkedIn',
  url: '',
  ...over
});

/** A page of Google Jobs as PrismCrawl answers it. `next` asks for the page after it, and is empty when there is none. */
export const jobsAnswer = (results: readonly unknown[], next = ''): Answer => ({ body: { success: true, data: { format: 'json', content: { results, has_next_page: next !== '', next_page_token: next } } } });

/** Answers for Google Jobs as PrismCrawl does, with what `answer` makes of each call. */
export const answerJobs = (outside: SearchStandIn, answer: (asked: AskedJobs) => Answer) => outside.respond(JOBS_PATH, ({ body }) => answer(JSON.parse(body) as AskedJobs));
