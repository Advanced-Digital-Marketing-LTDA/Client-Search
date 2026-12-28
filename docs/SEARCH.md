# Search providers

ClientSearch finds posts only through APIs. It never opens the pages it reports on itself: engines give extracts of them, and [Apify](#apify) runs scrapers that read whole posts. The code is in `src/lib/server/search`. `searchProvider()` runs one search on one provider for a workspace, on the key its plan uses (see [ENVIRONMENT.md](ENVIRONMENT.md)), and returns each find once, with the number of calls it took and, for xAI, the X posts read.

## Sites

Each site a search can pick maps to the filters below (`src/lib/search/sites.ts`). A result is kept only when its link is on a picked site: on the domain or a subdomain of it, and under the path where one is given. When the open web is picked, a link on any site of the table is kept as that site's, and any other as "Open web".

| Site | Filter |
| --- | --- |
| Open web | none |
| Reddit | reddit.com |
| X | x.com |
| Upwork | upwork.com |
| Indeed | indeed.com/viewjob, the page of one job ad |
| Job and gig boards | weworkremotely.com, remoteok.com, remotive.com, freelancer.com, peopleperhour.com |
| Forums and Q&A sites | quora.com, indiehackers.com |
| Public Facebook groups | facebook.com/groups/ |
| LinkedIn posts | linkedin.com/posts/, linkedin.com/feed/update/ |
| Instagram | instagram.com |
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
| DataForSEO | Google Organic live, first 10 results | 1 site with its path, by `site:` | Google's past hour, day, week, month or year |
| xAI | Grok `grok-4.7` with X Search | X only | whole days |
| Gemini | `gemini-3.8-flash` with Grounding with Google Search | all sites, named in the request | days, named in the request |
| [Apify](#apify) | one scraper run, up to 20 Indeed ads, 10 Reddit posts or 20 Instagram posts | Indeed, Reddit or Instagram, 1 a call | Indeed's past 1, 3, 7 or 14 days; Reddit to the second; Instagram from a first day |

A call returns only so many results, so no two sites of the table are asked for in one call, or one with many posts could take up the results of the others. Each gets calls of its own, except on Gemini, which has no such limit and takes every site but the open web in one request that asks it to search each and favor none (`siteGroups()`). Each [subreddit](#building-a-search) a search names is asked for in a call of its own as well. Where a provider takes only domains, the paths are checked on the results. Brave is asked for plain text, so the `<strong>` tags it adds to matches by default cannot hide a phrase to leave out. A result is left out when its title holds one of those phrases. One without a title is checked by its text instead: xAI and Gemini never give a title, and their text is their own line about the post; Exa, Parallel and You.com give none for some pages. A find with neither is kept, and the log warns how many a search kept that way. The text under a title is not checked, and no provider is sent them as `-"phrase"`, because a page may quote a seller's reply to a buyer's post. xAI, which reads one post at a time, and Gemini, for titles, are told of them in the request.

## Apify

An engine gives only a short extract of a page, and a job ad's extract rarely says that the job is full-time. Apify's scrapers (`providers/apify.ts`) give the whole post, up to 4,000 characters of which Claude reads:

| Site | Scraper | What is read |
| --- | --- | --- |
| Indeed | `valig/indeed-jobs-scraper` | The ad, after lines with its job type, place, pay and Indeed's own labels, such as "Remote". Expired ads are left out. |
| Reddit | `clearpath/reddit-search-scraper` | The newest posts that hold the words of the phrase, without comments. Removed posts are left out. |
| Instagram | `apidojo/instagram-hashtag-scraper` | The captions of posts found by the phrase, as words rather than a hashtag |

One key (`APIFY_API_TOKEN`) runs all three. Only the fields named in the code leave Apify, so the authors and comments of posts never reach ClientSearch, and the text is dropped once Claude has read it, as with every find. Each call starts a run and waits for it: Apify stops one after 55 seconds, ClientSearch waits for 60, and up to 5 run at once. A run that fails, or one whose every row cannot be read, fails the search. Since Apify searches only these three sites, it takes them over from the other engines a search picks ([Building a search](#building-a-search)).

## Language

A search looks for posts in one language, English, Spanish or Portuguese (`src/lib/search/languages.ts`), and each provider is asked for it in its own way:

| Provider | How the language is asked for |
| --- | --- |
| Perplexity | `search_language_filter` |
| Brave | `search_lang`: `en`, `es` or `pt-br` |
| Tavily | `language` with `filter_by_language` |
| You.com | `language`: `EN`, `ES` or `PT-BR` |
| Bright Data | Google's `lr` and `hl` |
| DataForSEO | `language_code` with a country: English from the United States, Spanish from Spain, Portuguese from Brazil |
| Parallel, xAI, Gemini | In the words of the request. xAI and Gemini also write their line about each post in that language, since it stands in for the post's text. |
| Exa | Not at all: it reads the language from the phrase itself |
| Apify | On Indeed by the country: English in the United States, Spanish in Spain, Portuguese in Brazil. Not at all on Reddit and Instagram, where the phrase decides. |

Whatever a provider returns, a post in another language scores 0 for the search, and another search can still bring it ([SCORING.md](SCORING.md#language)). Calls for ordinary posts in a community ask for no language, except on DataForSEO, which needs one and gets English.

## Look-back

The search's span (the last hour, 6 hours, 24 hours, 3 days, 7 days, 30 days, or a date range) maps to the narrowest filter the provider has that covers all of it (`window.ts`). A "past month" filter is counted as 28 days, except Brave's, which its docs give as the last 31 days, and a range of days goes a day wider at each end, because the providers' docs leave open whether a bound is inclusive. Results dated before the span or after its end (or after the search, for a span up to now) are then dropped. A result with no date is kept, since only the provider's filter places it. Gemini's results never carry a date, so its span rests on the request alone; `Search finished` logs how many finds are `undated`. A span that starts or ends after the search is refused. When no filter covers the span, the search is refused with an error. For example, Google's filters reach only up to now, so Bright Data and DataForSEO cannot search a range that ends in the past.

An X post's time comes from its id, which carries it, so X finds are always checked to the second.

## Gemini links

Gemini gives each source as a link through Google's redirect (`vertexaisearch.cloud.google.com`). ClientSearch reads where the redirect points from its `Location` header, without following it, so the page itself is never fetched. A link that does not redirect is left out and counted. A redirect that cannot be reached, or answers 429 or a server error, fails the search.

## Failures

A refused call (any status that is not OK), a body that stops arriving, a body that is not JSON, or a body that does not fit the provider's documented shape fails the search. So do a DataForSEO status other than 20000, an xAI answer whose status is not `completed`, and a Gemini answer that stopped for any reason other than `STOP`. The status is checked before the body is read, and a refused call's body is read only for the log. The log line names the provider, the status and the body, or the provider's own message for a DataForSEO or xAI status; the error names only the status, so a provider's own words never reach a page. The `Search stopped` line says how many calls had begun. Calls never follow a redirect, so a key in a request's headers cannot go to another host. A single result that does not fit is left out, and the count is logged at `warn`.

## The list of finds

`/app` lists the finds of the workspace the user owns, 25 to a page, and `/app/finds/<id>` shows one (`src/lib/server/finds.ts`).

- **Lists.** The inbox holds every find that is neither hidden nor done, the newest posts first. The others hold the new, done, won, lost or hidden finds, and the saved ones, the last saved first. Each can be narrowed by kind, platform, lowest score and search, and ordered by the highest score first.
- **Lowest score.** Unless the user picks a score, a find shows when it reaches its search's `min_score`, or 30 once that search is deleted. A find the user saved or marked as done, won, lost or hidden shows whatever it scored.
- **Low budget.** A find that pays under the [smallest budget](SCORING.md#budgets) of its search for the same unit is left out. The page says how many are, with a link that lists them. One the user saved or marked shows whatever it pays.
- **Where a find stands.** `workspace_finds.status` starts at `new` and becomes `opened` when the user opens the find's page. The user sets the rest there, with notes and the value won. A hidden find keeps where it stood in `status_before_hidden`, and goes back there when it is unhidden. ClientSearch does not record that a user follows the link to the post.
- **Done.** On a find's page the user marks it done with what they did (a comment, bid, reply, message or post), the client it was for and, when they want, the link to their own comment or bid. `actions` holds one row for each find of a workspace, with the time and, when it was for a client, the date in the client's time zone (`src/lib/server/actions.ts`). A change keeps the time; undoing deletes the row. The form starts from the client the find was a sales task for, or else the client of its search. A find marked `contacted` before this is listed as done too. Once it is in a client's final report ([REPORTS.md](REPORTS.md)) it can be neither changed nor undone.
- **Relevant or not.** On a find's page the user marks it for the search that brought it, which scores its later finds by the mark ([SCORING.md](SCORING.md)). Once that search is deleted there is nothing to mark.
- **Reply idea.** A button on a find's page asks for one ([SCORING.md](SCORING.md#reply-ideas)). It then stays there, with the links to past work from the business profile beside it for the user to add.
- **Saved finds.** Saving sets `workspace_finds.saved_at`, which keeps the find from the 90-day cleanup until the user unsaves it. A find marked done is kept too, until that is undone.

## Building a search

The pages under `/app/searches` list a workspace's searches and build, edit, pause, resume and delete them. Only the workspace's owner may open them: a member gets a 403, and another workspace's search is a 404. The form is read and checked in `src/lib/server/search-builder.ts`, and `src/lib/server/search-actions.ts` holds its load and actions.

- **Service or product.** What the search sells (`searches.sells`), a service unless changed. It decides how Claude drafts, scores and replies ([SCORING.md](SCORING.md#a-service-or-a-product)), not where the engines look. Gemini and xAI, which are asked in words, are asked for people who ask for, want to buy, want to hire or complain of what a phrase names, the same for both kinds, so searches of either kind can share a query.
- **Language.** The language of the posts it looks for (`searches.language`). A new search starts with the one picked under Settings, Search language (`workspaces.search_language`), English until its owner picks. Changing that leaves saved searches as they are. Every search saved before there was a choice is in English.
- **Phrases.** One on each line, at most 20, without repeats. When the workspace has a Claude key, "Draft phrases" fills both lists from all of the first step ([SCORING.md](SCORING.md#drafting-a-search)), at most 20 times an hour for each user. A draft saves nothing. Once finds of a preview are marked, the draft is sent them and the phrases too, and is refused until every field is valid.
- **Rotating phrases.** With "Rotate keywords" on (`searches.rotates`), each run asks the paid engines for one phrase, the next of the list ([Runs](#runs)). A new search has it off. It takes no more phrases than can each be searched within the 30 days one run covers, with a run left to try a failed one again, which is 3 for a weekly search; more are refused.
- **Platforms and engines.** Bluesky, Hacker News and Mastodon are listed first, ticked and locked, since every search reads them on every plan and with no engine key ([SOURCES.md](SOURCES.md#runs)). With no other platform and no engine picked, a search has them alone: it needs no engine key, only a Claude key, which scores its finds, and takes no credits, though on the hosted service it waits for a plan or a credit like any other ([BILLING.md](BILLING.md#what-is-sold)), its schedule and "Rotate keywords" count for nothing, and it cannot be previewed. That is how a new search starts when no engine has a key. Otherwise a new search starts with every platform but the open web, or with the ones its engine searches when that one searches only some. Every picked engine searches every picked platform it can. An engine that searches only some platforms, as xAI does X and Apify does Indeed, Reddit and Instagram, takes those, and the others leave them to it. A platform no picked engine searches, or an engine left with no platform, is refused, and so are platforms with no engine at all.
- **Lowest score.** `searches.min_score`, 0 to 100, 30 unless changed.
- **Audience and pain points.** Who the offer is for and the problems it solves for them, one on each line, at most 10. Both are needed to save, preview or draft phrases. "Draft pain points" fills the list from the offer and the audience ([SCORING.md](SCORING.md#audience-and-pain-points)).
- **Subreddits.** Where Reddit is picked, up to 10 subreddits to look in on their own (`searches.subreddits`), since a search of all of Reddit returns only its first results. Each adds a call for each phrase searched, on each engine that searches Reddit, by the subreddit's address, or by its name in front of the phrase on an engine that takes only whole sites. The call takes its credits like any other. The app suggests up to 5 for each search, on the list and on the search's page: those where it found the most posts it shows, without the ones its user hid or marked not relevant (`suggestedSubreddits()` in `src/lib/server/subreddits.ts`). They come from the finds the engines returned; Reddit is never opened. A subreddit is added only when the user adds it.
- **How you charge and smallest budgets.** `searches.charges`, and `searches.min_budgets` with one on each line in any unit, such as `$50 per design`, `R$1.500 por mês` or `€50 per hour` ([SCORING.md](SCORING.md#budgets)).
- **Emails.** Whether and when the search emails its new finds ([ALERTS.md](ALERTS.md)). It emails none unless turned on. The page fills in the browser's time zone.
- **Preview.** `previewSearch()` in `src/lib/server/preview.ts` runs the search once as it is filled in: every phrase on every picked engine over the look-back, 8 searches at a time, in at most 90 seconds. Claude scores 20 of the posts it finds, the newest of each platform in turn, with the places left in the last turn going to its newest posts, and the page shows them. The free sources are left out. It takes no credits and stores nothing. On the app's keys a workspace gets one, recorded in `workspaces.previewed_at` only when it has finds to show; on its own keys it may preview at will. Each user gets at most 10 an hour. When an engine fails, Claude fails or scores none of the finds, or it takes too long, the whole preview fails and the page says why.
- **Marks.** Finds marked relevant or not are kept with the search when it is saved, by title and summary, at most 20 (`searches.examples`). Its finds are scored by them ([SCORING.md](SCORING.md)).
- **Editing.** `updateSearch()` replaces every setting. A query that stays the same goes on where it was. A changed one gets a first run over the look-back, or from where the query it replaces left off when that is earlier, at most 30 days back (`search_queries.left_off_at`). One no longer asked is unlinked. A paused search stays paused, and so do paused emails; emails that stay on still bring the finds that wait for the next one. What a deleted search found stays.

The estimate (`src/lib/search/estimate.ts`) is worked out in the browser as the fields change, for a month of 30 days: runs, paid searches (runs × phrases, or one phrase while they rotate, × the calls each engine needs for its platforms), and credits each run, a day (a week for a weekly search) and a month at the chosen frequency, or searches on each of the workspace's own keys. Beside each engine the page shows the credits one of its searches takes, as a multiple of one. Over the monthly plan's credits, counting the workspace's other searches that are not paused, and a query they share with this one once, as runs charge it, it shows the credit packs that cover the rest for the least money (`src/lib/pricing.ts`). X posts read are not in it, since no one knows how many before a run; the card says what each takes. After a preview it also shows the finds to expect a month: for each platform, the posts the preview found, times the share of those scored that reach the lowest score and do not pay under a smallest budget; their sum over the days of its look-back, times 30. It is left out once the language, the offer, how the user charges, the smallest budgets, phrases, platforms or engines are no longer the ones previewed.

## Runs

Saved searches run on the worker (`src/lib/server/runner`). `saveSearch()` saves a workspace's search and links it to one query for each of its buyer phrases on each of its providers, and on each free source ([SOURCES.md](SOURCES.md#runs)). A query is what one provider call plan asks: the phrase, its language, the phrases to leave out, the sites and the subreddits, in lower case with single spaces, and how often it runs. Searches on the app's keys that ask the same thing as often share one query by its hash, so the provider is asked once for all of them. A lifetime workspace and every workspace on a self-hosted server keep their own queries, on their own keys. When a workspace gets the lifetime plan or loses it to a refund, `moveSearches()` links all of its searches again, and each goes on from where it left off.

- **Times.** Every query on one frequency (every 15 or 30 minutes, every 1, 3, 6 or 12 hours, daily or weekly) is due at the same times, whole intervals from midnight UTC: hourly runs come on the hour, daily ones at midnight UTC and weekly ones on Thursdays at midnight UTC. Every minute the worker's `search-dispatch` job records a run for each due query in `query_runs`, before any provider is called, and queues a `search-run` job for it in the same transaction.
- **Spans.** A query's run searches from 48 hours before where its last finished run left off (`covered_until`) up to the time the run is made, at most 30 days back. The 48 hours (`LATE_MS`) find the posts an engine listed only hours or days after they were written; one found before is stored, scored and shown once. They take no more calls, so no more credits, but an engine whose filters go by the day, week or month is asked for the narrowest of these that covers them, so on Google every run of a search that runs up to daily is asked for the past week. A post Claude refuses or gives no usable answer for is not asked about again (`declined_posts`); the run it was refused in says so, and later ones only log how many they passed over. A rotating phrase's first turn looks 48 hours past the look-back too. The free sources and xAI, which read posts from their own site, start where the last run left off, and Apify, whose scrapers use the sites' own searches, an hour before it (`SCRAPER_LATE_MS`). A failed or skipped run's span is picked up by the next one. A query with a run still going waits for it. A search link's first run looks back over the search's look-back and is the search's own: its finds and charge go to that search's workspace only.
- **Rotating.** A search whose phrases rotate asks each of its paid engines for one phrase at each of its times, in the order of the list, and starts over after the last. The turn is the phrase that engine searched longest ago, by its runs in `query_runs` or where the query it replaced left off, with one never searched before those (`phraseOfTurn()` in `plan.ts`); the dispatch passes over the queries of the rest. A phrase whose run failed is tried once more at the next time, at each of its turns, and one that could not be searched, such as for lack of credits, keeps its turn, so an engine that missed one can be a phrase behind the others. Its paid queries are its own, shared with no other search, so it is charged for its own turns alone. They have no separate first runs: the first phrase is searched at the first dispatch after the save that the search can take, and each phrase's first turn looks back over the look-back, at most 30 days from when it is made. An edit goes on with the rotation, and so does a change of plan. One that changes what the queries ask searches at once instead of at the next time: the phrase searched last again when its time has not passed, or else the next. The free sources are asked for every phrase as always.
- **Finding nothing.** Each time a search finds nothing, its wait doubles (`pace.ts`): an hourly search runs 2 hours after its first empty run, then 4, then 8, up to 14 days for a weekly search, 16 for one every 3 hours to daily and 21 days and 8 hours for one more often, so that one run, or the one after it when it fails, can still cover the wait. While phrases rotate, each turn that finds nothing doubles the wait, only as long as every phrase still comes round within 30 days. A run then searches the whole wait, so nothing in between is missed. Found means a new find the search shows: one that reaches its lowest score and does not pay under its smallest budgets. A search counts as empty only when all the runs made for it at one time are done and none brought such a find; a failed run is not an empty one, nor is one with posts Claude left unscored. As soon as any source brings one, the free sources too, or the search is saved or resumed, it runs at the chosen frequency again, and a run made before that no longer slows it. `searches.empty_runs` holds how many runs in a row were empty and `slowed_until` when the search is next due. A query stays due at its frequency's times, and the dispatch passes over it while every search that could take the run waits longer. So one several searches share runs when the first of them is due, for all of them, and one that failed or had no key is tried again at the chosen frequency. The free sources keep their 15 minutes, first runs do not count, and emails keep the times their user chose ([ALERTS.md](ALERTS.md#when-emails-come)).
- **Finds.** A run stores each find once by its link, without the fragment or tracking parameters; its hash also ignores `www.`, the scheme and a trailing slash, and takes an Instagram post by its code alone and an Indeed job by its key (`jk`), whichever country's site it is on. It keeps the link, site, title and date, never the text, and each workspace's score of it ([SCORING.md](SCORING.md)). A link whose find the retention sweep deleted (`expired_finds`) is not stored again. Each workspace on the query gets the find once, marked with its first search on the query.
- **Who gets a run.** A run is for each workspace with a search on the query that is not paused. A workspace whose run takes credits and that holds fewer than the run's fewest is left out, logged at `info`, and so is one with no key of its own for the provider, or no Claude key to score finds with, logged at `warn`. A query no workspace can take a run of moves to its next time without one, unless its phrase waits for its first turn in a rotation: that is looked at again at every dispatch, or once the search is resumed when it is paused; a queued run left with no workspace is marked `skipped`. A query no search uses any more is deleted at the next dispatch, unless a save is linking it at that moment.
- **Failures.** A failed call to the provider or to Claude fails the run's attempt, logged at `warn`, and the queue tries it again; on its last of 3 attempts the run is marked `failed` with the error, and no credits are taken. Finds an attempt gave out before it failed stay with their workspaces, and the next attempt scores only the rest. A run whose job failed for good without marking it is marked `failed` by the next dispatch, logged at `error`. A first run that failed is queued again by the first dispatch a run of its query's frequency after it failed, such as an hour later for an hourly search. One query that cannot be dispatched is logged and the others go on; the dispatch job then fails, so the queue records it.

## Credits

Credits come from the monthly plan and credit packs ([BILLING.md](BILLING.md)). Searches on the app's keys, on the hosted service, take them once their run finishes; the lifetime plan, self-hosted servers and the free sources take none. Each workspace a shared run is for is charged the run's full credits, the same as running it alone. Each charge is a row in `credit_entries`, and a workspace's balance is the sum of its rows. `usage_days` adds up each workspace's calls, X posts read and credits per UTC day and provider, on every plan. `search_usage_days` holds the part each search took, which goes when the search is deleted; the first run of a search counts on it, and after that a query that several searches of a workspace share counts on the oldest of them that is running.

| Provider | Credits |
| --- | --- |
| Perplexity | 1 a call |
| Bright Data | 2 a call |
| Brave, You.com | 5 a call |
| Tavily | 8 a call |
| Parallel | 11 a call |
| DataForSEO | 12 a call, 4 on the open web |
| Gemini, Exa | 14 a call |
| Apify | 3 a call on Indeed, 11 on Reddit, 16 on Instagram |
| xAI | 5 for each X post read |
| Reply idea | 1 ([SCORING.md](SCORING.md#reply-ideas)) |

A workspace must hold a run's credits for every call, and one X post on xAI, before a run is made for it. Just before it calls the provider, the run locks the workspace and sets those credits aside as a `search run hold` row, so two runs made at the same time cannot spend the same credits. When the run finishes, its finds scored, the hold becomes its charge; when an attempt fails or is lost, the hold is given back. When the run is deleted with its search or its query while it calls, the next dispatch gives the hold back, logged at `info`. How many posts an xAI call reads is known only once it answers, so an xAI run can take a balance below zero.

## Tests

`src/lib/server/testing/search-stand-in.ts` is a real HTTP server on the test machine that stands in for the providers. Tests queue the answer for each provider's endpoint, written from the provider's documented response, and read back what was sent.
