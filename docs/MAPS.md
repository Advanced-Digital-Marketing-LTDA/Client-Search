# Map search

`/app/map` lists businesses on Google Maps that have no website of their own, for a user to reach out to. `/app/map/searches` makes the searches that fill it, each for a kind of business in a place, such as plumbers in Austin, TX. Businesses come from the Places API (New) of Google Maps, read by the worker on the workspace's `googlemaps` key ([ENVIRONMENT.md](ENVIRONMENT.md#deployment-mode-and-provider-keys)). The code is in `src/lib/server/map`, and only the owner of a workspace sees either page.

## A run

A search runs once when it is made, and again each time its user asks. A user begins at most 30 runs an hour, and a search runs one at a time.

1. `addMapSearch()` or `runAgain()` holds the most credits the run may take, records the run on the search (`map_searches.run_id`) and queues a `map-search` job, in one transaction.
2. The job finds the place: a search for its id, then a call for its name and its box on the map (`locate()`).
3. It goes through that box (`sweep.ts`). Google lists 60 businesses at most for one search, so a box that lists as many is cut in four, and so on. These looks ask for ids alone, which takes no credits.
4. In a box with fewer, businesses read in the last 30 days (`FRESH_MS`), for any workspace, go on the list as they are. Pages of up to 20 businesses with their details are asked for only until they held the others.
5. Each page is stored and charged in one transaction, so a run that breaks off keeps what it got and charges only that.

A job works for 30 seconds, then queues another for the boxes left, so other jobs get their turn. A run ends in one of these ways (`map_searches.outcome`):

| Outcome | When |
| --- | --- |
| `done` | It went through the whole place. The log names the businesses Google Maps listed and then gave no details of. |
| `crowded` | It went through the whole place, but a spot too small to cut held more businesses than the 60 Google Maps lists. |
| `more` | It got as many businesses as its user picked, or the next part of the map needs more pages than are left. Running it again goes on from there, since what it has is known by then. |
| `too-large` | It took 1,000 looks. A smaller place helps. |
| `no-place` | Google Maps does not know the place, or takes its name for a business. |
| `key-refused` | Google turned the key down, or the key the run began on is gone or cannot be read. |
| `failed` | Google Maps or the database failed. The log says how. |
| `lost` | The server stopped. The `lost-map-searches` job ends, every 5 minutes, a run that did not get on for 15 minutes and has no job left. |

## Credits

Finding the place takes 5 credits and each page of details 35, on the app's key. Lifetime plans and self-hosted servers run on their own key and take none. What a run does not use of the credits held for it comes back when it ends. Automatic top-up ([BILLING.md](BILLING.md)) does not count what is only held. Settings, Usage shows what map searches took apart from the other searches.

## Businesses

- `businesses` holds each business once by its id at its source: its name, what it does, address, phone number, website, rating, number of reviews and whether it closed. A run that reads it again replaces them. A business Google Maps says closed, for now or for good, is not listed.
- `website_kind` tells what its website is (`websiteKindOf()`): `none`; `page`, for one on a social network, booking site or directory (`PAGE_HOSTS`); or `own`. The list starts with the first two.
- `workspace_businesses` holds a workspace's list: which search brought each and where its user stands with it, `new`, `contacted` or `hidden`. A run that finds it again changes neither. Businesses stay when their search is deleted.
- The daily sweep deletes a business no workspace has once it was read over 60 days ago ([DATABASE.md](DATABASE.md#retention-sweep)).

ClientSearch opens neither the websites nor the pages of these businesses.

Companies found on Instagram are kept in the same tables ([INSTAGRAM.md](INSTAGRAM.md)).
