import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from '../src/lib/server/testing/claude-stand-in.js';
import { answerAsGoogleMaps } from '../src/lib/server/testing/google-maps.js';
import { answerAsPrismCrawl, answerJobs, jobAd, jobsAnswer, resultsAnswer } from '../src/lib/server/testing/prismcrawl.js';
import { startMailCatcher } from '../src/lib/server/testing/mail-catcher.js';
import { startSearchStandIn, type SearchStandIn } from '../src/lib/server/testing/search-stand-in.js';
import { answerAsStripe } from '../src/lib/server/testing/stripe.js';
import { answerAsTelegram } from '../src/lib/server/testing/telegram.js';

/** The offer the stand-in for Claude declines to draft for. */
export const DECLINED_OFFER = 'an offer it declines';

/** The pain points the stand-in for Claude drafts for every offer. */
export const PAIN_POINTS = ['no builder calls back', 'prices keep changing', 'the garden stays a mess'];

/** The businesses the stand-in for Google Maps has in Austin, TX. */
const BUSINESSES = [
  { id: 'e2e-joes', fields: { displayName: { text: 'Joe’s Plumbing' }, rating: 4.5, userRatingCount: 12 } },
  { id: 'e2e-anns', fields: { displayName: { text: 'Ann’s Plumbing' }, websiteUri: 'https://www.facebook.com/anns-plumbing', userRatingCount: 30 } },
  { id: 'e2e-big', fields: { displayName: { text: 'Big Plumbing' }, websiteUri: 'https://big-plumbing.example/', rating: 5, userRatingCount: 900 } },
  // Listed only to a look for new listings.
  { id: 'e2e-soon', fields: { displayName: { text: 'Soon Plumbing' }, businessStatus: 'FUTURE_OPENING' } }
].map((business, at) => ({ ...business, lat: 30.2 + at / 10, lng: -97.5 }));

/** The accounts the stand-in for PrismCrawl finds for every word, of which Claude takes the ones that print. */
const ACCOUNTS = [
  { url: 'https://www.instagram.com/kong.prints/', title: 'Kong Prints (@kong.prints) • Instagram photos and videos', snippet: 'We print shirts in Austin. +1 512-555-0147' },
  { url: 'https://www.instagram.com/shirt_fans/', title: 'Shirt fans (@shirt_fans) • Instagram photos and videos', snippet: 'A fan page' }
];
/** The words the stand-in for Claude suggests for every kind of company. */
export const COMPANY_WORDS = ['screen printing', 'dtf'];

/** The ads the stand-in for PrismCrawl finds on Google Jobs for every search, of which Claude takes the one that is not for employees. */
const ADS = [jobAd(), jobAd({ title: 'Staff web designer', description: 'Full-time, on our payroll.' })];
/** The searches of Google Jobs the stand-in for Claude suggests for every service. */
export const JOB_SEARCHES = ['remote freelance web designer jobs', 'white label web design jobs remote'];

/** Two homepages of the stand-in for the web that no test had checked yet, by host: one that opens, and one whose server is broken. */
export const newHomepages = () => {
  const id = randomUUID().slice(0, 8);
  return { opens: `bakery-${id}.homepages.example`, broken: `closed-${id}.homepages.example` };
};
/** What the stand-in for Claude says of every homepage. */
export const DESIGN = { page: 'website', score: 85, reasons: ['On a phone the text is too small to read without zooming'] };

function portIn(name: string, use: string): number {
  const port = Number(process.env[name]);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Set ${name} to ${use}`);
  return port;
}

/** What it suggests to search for: a service on Google Jobs, or a kind of company on Instagram. */
const wordsFor = (context: Record<string, unknown>) => ('service' in context ? JOB_SEARCHES : COMPANY_WORDS);

/** Stands in for Claude for the app's pages: answers a model being tried, scores the posts of a search, one at a time, and picks every one of a list of ordinary posts. */
function answerPagesAsClaude(outside: SearchStandIn): void {
  outside.respond(MESSAGES_PATH, request => {
    const asked = claudeRequest(request);
    const wanted = asked.output_config.format.schema.properties as Record<string, unknown>;
    if ((asked.input as { offer?: string } | null)?.offer === DECLINED_OFFER) return claudeAnswer('', { stop_reason: 'refusal' });
    if ('painPoints' in wanted) return claudeAnswer({ painPoints: PAIN_POINTS });
    if ('words' in wanted) return claudeAnswer({ words: wordsFor(asked.context) });
    if ('exclusions' in wanted) return claudeAnswer({ phrases: Array.from({ length: 10 }, (_, n) => `who builds pools ${String.fromCodePoint(97 + n)}`), exclusions: ['for hire'] });
    const input = asked.input as { posts?: { number: number }[] } | null;
    if (input === null) return claudeAnswer({ ready: true });
    const { posts } = input;
    return claudeAnswer(posts ? { posts: posts.map(({ number }) => ({ post: number, summary: 'Asks what others would do.' })) } : PLAIN_SCORE);
  });
}

/** Stands in for Claude for the worker, which has only accounts, job ads and homepages checked. Its key is refused for all else, so no post of a public feed is scored. */
function answerWorkerAsClaude(outside: SearchStandIn): void {
  outside.respond(`/worker${MESSAGES_PATH}`, request => {
    const asked = claudeRequest(request);
    if (asked.pictures.length === 2) return claudeAnswer(DESIGN);
    const input = asked.input as { companies?: { number: number; text: string }[]; ads?: { number: number; title: string }[] } | null;
    if (input?.ads) return claudeAnswer({ ads: input.ads.map(({ number, title }) => ({ number, hires: title.includes('Freelance') ? ['freelancer', 'agency'] : [], rightWork: true, rightBusiness: true, remote: true, business: 'dental clinic', pay: '$60 an hour', daysAgo: 3, summary: 'A dental clinic wants a new website.' })) });
    if (!input?.companies) return { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
    return claudeAnswer({ companies: input.companies.map(({ number, text }) => ({ number, rightKind: text.includes('print'), place: 'there', city: 'Austin' })) });
  });
}

/** Stands in for the web, with the homepages of `newHomepages`. */
function answerAsHomepages(outside: SearchStandIn): void {
  outside.respond('/', ({ headers }) => (headers.host?.startsWith('bakery-') ? { headers: { 'content-type': 'text/plain' }, body: 'Welcome to our bakery' } : { status: 503, body: 'Closed' }));
}

/**
 * Starts the local mail catcher the app under test sends to (its SMTP_URL must be smtp://127.0.0.1:E2E_SMTP_PORT) and
 * writes each message to a folder the test workers read. Also starts the stand-in for Perplexity, which finds two posts,
 * Google Maps, with three businesses in Austin, PrismCrawl, with two Instagram accounts and two job ads, Claude, which scores them, picks ordinary posts and checks the accounts, ads and homepages, the homepages themselves, Telegram, where a test presses Start by posting to /telegram/start, and Stripe, with a page
 * to pay each checkout on; the app under test reaches it by preloading e2e/outside.mjs.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = portIn('E2E_SMTP_PORT', 'the port in the app’s SMTP_URL, for example 2525');
  const outside = await startSearchStandIn(portIn('E2E_OUTSIDE_PORT', 'the port the app under test finds the outside services at, for example 2526'));
  const results = ['Pool wanted in Austin', 'Pool tiles for sale'].map((title, at) => ({ title, url: `https://www.reddit.com/r/pools/comments/${at}/`, snippet: 'Who can build one?', date: null }));
  outside.respond('/perplexity/search', () => ({ body: { results } }));
  answerPagesAsClaude(outside);
  answerWorkerAsClaude(outside);
  answerAsHomepages(outside);
  answerAsPrismCrawl(outside, () => resultsAnswer(ACCOUNTS));
  answerJobs(outside, () => jobsAnswer(ADS));
  answerAsGoogleMaps(outside, { south: 30, west: -98, north: 31, east: -97 }, () => BUSINESSES);
  const telegram = answerAsTelegram(outside, '/telegram');
  outside.respond('/telegram/start', ({ body }) => {
    telegram.press(body, 1);
    return {};
  });
  answerAsStripe(outside, '/stripe');
  const mailbox = mkdtempSync(join(tmpdir(), 'clientsearch-e2e-mail-'));
  process.env.E2E_MAILBOX_DIR = mailbox;
  let count = 0;
  const catcher = await startMailCatcher({ port, onMessage: mail => writeFileSync(join(mailbox, `${String((count += 1)).padStart(6, '0')}.json`), JSON.stringify(mail)) });
  return async () => {
    await outside.close();
    await catcher.close();
  };
}
