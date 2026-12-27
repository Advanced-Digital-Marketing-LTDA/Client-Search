# Map search

`/app/map` lists businesses on Google Maps that have no website of their own, for a user to reach out to. `/app/map/searches` makes the searches that fill it, each for a kind of business in a place, such as plumbers in Austin, TX. Businesses come from the Places API (New) of Google Maps, read by the worker on the workspace's `googlemaps` key ([ENVIRONMENT.md](ENVIRONMENT.md#deployment-mode-and-provider-keys)). `/app/map/websites` lists the businesses whose own website looks bad or is gone, and `/app/map/new` those that are new on the map. The code is in `src/lib/server/map`, and only the owner of a workspace sees these pages.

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

## Checks of websites

A user has the websites on their list checked, those of the businesses with the most reviews first, or types in up to 50 addresses, which go on the list as businesses of their own (`businesses.source` is `typed`). A check runs one at a time in a workspace, on its Anthropic key.

1. `checkListed()` or `checkTyped()` holds a credit for each website, records the check with the homepages left to look at (`website_checks`) and queues a `website-check` job, in one transaction. A homepage is the website's address without what comes after a `?` or `#` (`businesses.homepage`). One checked in the last 30 days, for any workspace, is left out.
2. The job (`look.ts`) has the browser open each homepage once and photograph its top as a computer (1280 pixels wide) and a phone (390) show it.
3. Claude looks at both pictures and answers with a score from 0, a good design, to 100, a bad one, and up to three reasons (`ai/design.ts`).
4. What was found is stored in `websites`, once for every business with that website, and charged in one transaction.

A job works for 30 seconds, then queues another, as a run does. A check ends as `done`, `key-refused`, `failed` or `lost`, for the same reasons as a run, and `lost-website-checks` ends the lost ones.

A website at which only the browser or Claude's answer fails is passed over: it stays unchecked, the check goes on with the others and ends as `failed`. At the third one the check stops, since then more is wrong than a website. It also stops when the browser's container is gone, or when that container can no longer reach the outlet, so a fault here never counts as a website that is down.

| State | What it means | Credits |
| --- | --- | --- |
| `scored` | Claude scored the design. | 1 |
| `lost` | Something else is there now, such as a page that sells the domain. | 1 |
| `blocked` | It shows a bot check, an error or nothing. Or Claude refused to look at the pictures, which takes no credit. | 1 |
| `elsewhere` | It leads to a page on another site (`PAGE_HOSTS`) or on a platform ClientSearch searches. | 0 |
| `unreached` | It did not open. The `website-retry` job opens it again a day later. If it opens then, it counts as not checked, and so does one that was not opened again after two days (`RETRIED_MS`). | 0 |
| `down` | It did not open a day later either. | 0 |

The list starts with websites that score at least 50 and those that are `lost`, `elsewhere` or `down`.

### The browser

The pages are written by strangers, so the browser runs in a container of its own (`browser` in `compose.yaml`) that has no network, no settings of the app and no way to the database. It meets the worker over two Unix sockets in a volume they share (`BROWSER_SOCKETS`):

- `outlet.sock` is the browser's only way out: a proxy in the worker (`browser/outlet.ts`) that lets through ports 80 and 443 of public addresses, and never a platform ClientSearch searches.
- `camera.sock` is where the worker asks for photos (`browser/studio.ts`, `browser/camera.ts`).

The browser says what it is and gets past no bot check. It opens one homepage at a time, in a profile that is thrown away after.

## New listings

A user watches a map search, and picks how many businesses a day it may get at most. Its place is then gone through once a day, a *look*.

1. `watchSearch()` saves the watch (`map_watches`) and begins its first look: it holds the credits the look may take, records it (`look_id`) and queues a `map-look` job, in one transaction. `map-look-dispatch` begins the later ones, every 5 minutes for those that are due.
2. The job (`look-around.ts`) goes through the place as a run does, asking for ids alone, businesses that are still to open included. The box of the place is kept, so it is found once.
3. The first look only notes which businesses are there (`map_sightings`). A look that broke off before it saw the whole place leaves that to the next one.
4. A later look reads each business it never saw, one by one, and notes it. One that was read in the last 30 days, for any workspace, is taken as it is. One that Google Maps fails to tell of is passed over and left to the next look, and the look ends as `failed`; at the third one it stops. One whose answer does not fit what Google Maps documents counts as failed too, but is not asked for again.
5. Each is stored and charged in one transaction. A business goes on the workspace's list unless it closed. It counts as a new listing (`workspace_businesses.listed_at`) when it has at most 10 reviews (`NEW_REVIEWS`): one with more was there before, and Google Maps only did not list it.

Google Maps does not say when a business was added, so a new listing is dated by the look that first saw it. In a spot too small to cut that holds more businesses than Google Maps lists, no new ones are looked for, since Google picks which it lists. Those it does list are noted.

A look ends as a run does (`map_watches.outcome`), `more` when it got as many as its user set, or as `no-credits` when the workspace had too few to begin it. After `too-large` and `no-place` there is no next look: saving such a watch only changes its settings, and stopping it and watching again begins a new one. `lost-map-looks` ends the lost ones. Stopping a watch, or deleting its search, ends its look too, and deletes what the watch saw but not what it found.

A watch tells its user of new listings by email, on their devices and in Telegram ([ALERTS.md](ALERTS.md#new-listings)).

Finding the place takes 5 credits, once, and each business that is read 20, also one that turns out not to be new, on the app's key. A look keeps to the number that was set when it began, which its credits are held for. The daily look itself takes none.

Companies found on Instagram are kept in the same tables ([INSTAGRAM.md](INSTAGRAM.md)), and searches for job openings in `map_searches` ([OPENINGS.md](OPENINGS.md)).
