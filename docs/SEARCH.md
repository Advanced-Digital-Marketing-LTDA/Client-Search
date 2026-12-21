# Search providers

ClientSearch finds posts only through search APIs. It never opens the pages it reports on. The code is in `src/lib/server/search`. `searchProvider()` runs one search on one provider for a workspace, on the key its plan uses (see [ENVIRONMENT.md](ENVIRONMENT.md)), and returns each find once, with the number of calls it took and, for xAI, the X posts read.

## Sites

Each site a search can pick maps to the filters below (`sites.ts`). A result is kept only when its link is on a picked site: on the domain or a subdomain of it, and under the path where one is given. When the open web is picked, any other link is kept as "Open web".

| Site | Filter |
| --- | --- |
| Open web | none |
| Reddit | reddit.com |
| X | x.com |
| Upwork | upwork.com |
| Job and gig boards | weworkremotely.com, remoteok.com, remotive.com, freelancer.com, peopleperhour.com |
| Forums and Q&A sites | quora.com, indiehackers.com |
| Public Facebook groups | facebook.com/groups/ |
| LinkedIn posts | linkedin.com/posts/, linkedin.com/feed/update/ |
| Threads | threads.com, threads.net |

## Providers

| Provider | Call | Sites a call | Time filter |
| --- | --- | --- | --- |
| Perplexity | Search API, Fast, 20 results | 20 domains | past hour, day, week, month or year; or a range of days |
| Brave | Web Search, 20 results | 1 site, by `site:` | past day, week, month or year; or a range of days |
| Tavily | basic search, 20 results | 300 domains | past day, week, month or year; or a range of days |
| You.com | Web Search, 20 results | 500 domains | past day, week, month or year; or a range of days |
| Exa | Lite search, 20 results | 1,200 domains with paths | a published-date range to the second |
| Parallel | Turbo search, 20 results | 200 domains | a first day, up to now |
| Bright Data | SERP API, Google's first page as JSON | 1 site with its path, by `site:` | Google's past hour, day, week, month or year |
| DataForSEO | Google Organic live, first 10 results, United States, English | 1 site with its path, by `site:` | Google's past hour, day, week, month or year |
| xAI | Grok `grok-4.7` with X Search | X only | whole days |
| Gemini | `gemini-3.8-flash` with Grounding with Google Search | all sites, named in the request | days, named in the request |

Where a provider takes only domains, the paths are checked on the results. Brave is asked for plain text, so the `<strong>` tags it adds to matches by default cannot hide a phrase to leave out. Phrases to leave out go into the query as `-"phrase"` where the provider reads search operators (Brave, Bright Data, DataForSEO) and into the request in words for xAI and Gemini. Every provider's results are also checked for them.

## Look-back

The search's span (the last hour, 6 hours, 24 hours, 3 days, 7 days, 30 days, or a date range) maps to the narrowest filter the provider has that covers all of it (`window.ts`). A "past month" filter is counted as 28 days, except Brave's, which its docs give as the last 31 days, and a range of days goes a day wider at each end, because the providers' docs leave open whether a bound is inclusive. Results dated before the span or after its end (or after the search, for a span up to now) are then dropped. A result with no date is kept, since only the provider's filter places it. Gemini's results never carry a date, so its span rests on the request alone; `Search finished` logs how many finds are `undated`. A span that starts or ends after the search is refused. When no filter covers the span, the search is refused with an error. For example, Google's filters reach only up to now, so Bright Data and DataForSEO cannot search a range that ends in the past.

An X post's time comes from its id, which carries it, so X finds are always checked to the second.

## Gemini links

Gemini gives each source as a link through Google's redirect (`vertexaisearch.cloud.google.com`). ClientSearch reads where the redirect points from its `Location` header, without following it, so the page itself is never fetched. A link that does not redirect is left out and counted. A redirect that cannot be reached, or answers 429 or a server error, fails the search.

## Failures

A refused call (any status that is not OK), a body that stops arriving, a body that is not JSON, or a body that does not fit the provider's documented shape fails the search. So do a DataForSEO status other than 20000, an xAI answer whose status is not `completed`, and a Gemini answer that stopped for any reason other than `STOP`. The status is checked before the body is read, and a refused call's body is read only for the log. The log line names the provider, the status and the body, or the provider's own message for a DataForSEO or xAI status; the error names only the status, so a provider's own words never reach a page. The `Search stopped` line says how many calls had begun. Calls never follow a redirect, so a key in a request's headers cannot go to another host. A single result that does not fit is left out, and the count is logged at `warn`.

## Tests

`src/lib/server/testing/search-stand-in.ts` is a real HTTP server on the test machine that stands in for the providers. Tests queue the answer for each provider's endpoint, written from the provider's documented response, and read back what was sent.
