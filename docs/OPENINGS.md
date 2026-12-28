# Job search

`/app/openings` lists remote job openings for freelancers and agencies, for a user to answer on the site each is posted on. `/app/openings/searches` makes the searches that fill it, each for a service in a country, at any business or only at some types, such as web design in the United States, at dental clinics. Only Google Jobs is read, through [PrismCrawl](https://www.prismcrawl.com/google); the sites the ads are posted on are never opened. The code is in `src/lib/server/openings`, and only the owner of a workspace sees either page.

It runs on the workspace's `prismcrawl` and `anthropic` keys ([ENVIRONMENT.md](ENVIRONMENT.md#deployment-mode-and-provider-keys)). Searches and runs are kept as map searches are ([MAPS.md](MAPS.md)), in `map_searches` with the source `jobs`: `kind` is the service, `words` the searches of Google Jobs and `business_types` the types of business, empty for any. `place` is the name of the country; searches made while they still took a place have one there, which is neither looked at nor shown. The openings are in `openings`, each workspace's its own.

## A run

`addOpeningsSearch()` or `runAgain()` holds the most credits the run may take and queues an `openings-search` job, which `runOpeningsSearch()` does in one go. A search runs when it is made and when its user presses "Search again".

- **Searches.** Up to 8, as the user typed them. `suggestSearches()` in `src/lib/server/ai/openings.ts` has Claude suggest them for the service, such as "remote freelance web design jobs" or "vagas designer freelancer remoto", and the user edits them. The page also offers examples that found remote freelance or agency work in our tests in the United States in December 2026. The country goes to PrismCrawl on its own, and the types of business go only to Claude: in our tests in December 2026, Google Jobs showed nothing for searches that named a type.
- **Reading.** `findAds()` reads up to 3 pages for each search, all at the same time, with the waits, tries and limits of an [Instagram search](INSTAGRAM.md#a-run). An ad is known by its employer, title and location (`keyOf()`), so one that several sites post is kept once. An ad without a title, an employer or a link is left out and counted in the logs.
- **Check.** `checkOpenings()` has Claude read each ad that is not on the workspace's list yet, 10 in a call, without contact details and names of people. It keeps the ones for that service, at a business of the types asked for, that say all of the work can be done remotely from the country, and that a freelancer or an agency can take, white label work included. It goes by the ad's text, since the kind of employment Google shows is often wrong. An ad for employees alone is never kept, and neither is a position one person fills on contract or one whose business cannot be told when types were asked for. Ads it turns down are not kept, so a later run checks them again.
- **Keep.** The openings, the charge and the end of the run are stored in one transaction, with who each is open to, the kind of business, the pay, the day it was posted and a summary by Claude. The ad's text is not stored. An opening that is found again keeps its status, and `seen_at` moves on.

The retention sweep deletes an opening 90 days after a search last found it, unless it is marked contacted.

## Credits

Each page of Google Jobs that can be used takes 1 credit on the app's keys, so a search of Google Jobs takes up to 3. The check and the suggested searches take none. Lifetime plans and self-hosted servers run on their own keys and take none. A run that does not finish keeps no opening and takes none. The usage page counts these pages apart from those of Instagram searches, as the provider `openings`.

## Failures

A run ends as an Instagram search does ([INSTAGRAM.md](INSTAGRAM.md#failures)). PrismCrawl answers 400 to a search it cannot make, which ends the run as `no-place` when no other search was read.
