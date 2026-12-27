# Free sources

Hacker News, Mastodon and Bluesky need no key and cost no credits, so every search reads them (`src/lib/server/sources`), also one with no search engine. This module reads them and returns finds; the search runner calls them ([Runs](#runs)). A find from a free source has the same shape as a search find (link, title, snippet, date) and names its source.

| Source | How it is read | What counts as a find |
| --- | --- | --- |
| Hacker News | Algolia's free HN Search API, `search_by_date`, one call for up to 1,000 hits | Stories and comments in the span that Algolia matches and that hold every word of the buyer phrase in their title or text |
| Hacker News freelancer thread | The monthly "Ask HN: Freelancer? Seeking freelancer?" thread of each month the span touches, through the same API | Every top-level comment in it that starts "SEEKING FREELANCER", whatever its words, since each is someone hiring. Only for searches in English, the thread's language |
| Mastodon | The public hashtag timeline of `#hiring`, `#freelance` and `#getfedihired` on each instance in `SOURCE_ENDPOINTS` | Posts in the span that hold every word of the buyer phrase |
| Bluesky | Jetstream's live tail of new posts, over one WebSocket | Posts that hold every word of the buyer phrase |

Each find links to the post on its own site (`news.ycombinator.com`, the Mastodon post's page, `bsky.app`). ClientSearch reads only these APIs and never opens those pages. Phrases to leave out drop a find from every source, freelancer comments included. On Hacker News they are looked for in what the story or comment says itself, not in the title of a comment's thread.

Each search returns its finds and its `failures`: the parts that failed while the rest went on, each logged.

## Matching

"Every word" means each word of the buyer phrase appears in the post as a whole word, in any order and any case. A phrase to leave out must appear as written, in any case. Both read styled letters (𝗯𝗼𝗹𝗱, ｗｉｄｅ) as plain ones and ß as ss. A phrase made only of signs, such as `!!!`, would match every post, so the free sources refuse it. Hacker News and Mastodon send HTML; it is read as plain text first (`text.ts`).

## Hacker News

One call returns up to 1,000 hits, which is also the most Algolia returns for a query. When more match, `Free source results cut short` is logged with both counts, and the call is named in `failures` (`search`, `threads`, or the thread's title) while its hits are still kept. The freelancer thread is found by its exact title. When two stories share it, the one with the most comments is read. In a month's first 4 days a missing thread is logged at `warn` as `Hacker News freelancer thread not up yet`, since it goes up on the month's first weekday. After that a missing thread is logged at `error` as `Hacker News freelancer thread not found` and returned in `failures`, and the other finds are still returned. Any failed call fails the search, logged as `Free source search stopped` with the call that failed.

## Mastodon

The instances are those whose `timelines_access.hashtag_feeds` setting is `public`, checked on 21 Dec 2026: mastodon.social, mas.to, fosstodon.org, mastodon.online and techhub.social. Each is read page by page, 40 posts a page, back to the start of the span, for at most 5 pages; past that, `Free source results cut short` is logged and the instance is named in `failures` while its posts are still kept. A post that reaches several instances is kept once, by its URI. An instance that fails, or sends a page with no post that can be read, is logged as `Mastodon instance failed` and named in `failures`, and the others go on. Posts from the pages read before the failure are kept. When every instance fails, or none is set, the search throws. A search called off throws at once, without logging the instances as failed.

## Bluesky

`listenToJetstream()` opens `wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents` for `app.bsky.feed.post` commits only and calls `onPost` for each new post, one at a time. `blueskyFind()` turns a post into a find for a search when it matches. A post's time is when Jetstream saw it, not the time the post claims.

- **Reconnecting.** When the connection closes, `Bluesky stream closed` is logged with the code and the cursor, after `Bluesky connection failed` with the error when there was one, and the listener reconnects from the last event it handled. Jetstream sends that event again, so `onPost` must be safe to run twice for one post; its `uri` names it. The wait starts at `retry.firstMs` and doubles while connections bring nothing, up to `retry.maxMs`.
- **Catching up.** After a reconnect Jetstream sends everything missed at once, thousands of posts in under a second. When 1,000 events wait to be handled, `Bluesky stream held back` is logged at `debug` and no more are read until all of them are handled; Jetstream keeps the rest meanwhile. If it closes the connection instead, the listener reconnects from the last event it handled. The stream is read with the `ws` package because Node's own WebSocket cannot be held back.
- **Silence.** A stream with no event for `idleMs` is taken as dead: `Bluesky stream went quiet` is logged, and the listener closes it and reconnects.
- **Bad events.** An event that is not a Jetstream message, a commit or a post is logged as `Bluesky event left out` with the reason, and the stream goes on. Only readable events count as a connection bringing something, for the wait before reconnecting.
- **Failures.** The listener stops, logs `Bluesky stream failed` at `error` and throws a `JetstreamStopped` when `onPost` throws or no waiting event is handled for `idleMs`, or when 100 events in a row cannot be read (the stream's format is not the one documented). Its `cursor` is the last event handled, to start again from, and its `cause` is the failure. It throws without waiting for the handler, so one that hangs is reported, even when a handler for an earlier event is still running; a listener started again from the cursor can then hand that event on while the first handler runs, so `onPost` must also be safe to run twice at the same time.
- **Stopping.** The signal closes the stream. The listener waits for the posts already received to be handled before it resolves, so the cursor covers every post handed on; a handler that never settles keeps it from resolving.

## Runs

Every buyer phrase of a saved search is also a query on each free source, shared by every workspace that asks the same thing, whatever its plan (`freeQueryPlan()` in `src/lib/server/runner/plan.ts`). A phrase must hold a word, so a search with a phrase made only of signs is refused when it is saved.

- **Hacker News and Mastodon** run as `search-run` jobs every 15 minutes, the same way as paid queries ([SEARCH.md](SEARCH.md#runs)), with the same first run over each search's look-back. They take no credits and add nothing to `usage_days`, so every workspace with a search on the query and a Claude key gets the run. On the hosted service it also needs a paid plan, the lifetime plan or a credit left ([BILLING.md](BILLING.md#what-is-sold)). A run whose source named parts in `failures` still finishes and stores what it found; it records `Left unread:` and those parts in its `error`, logged at `warn` as `Run finished with part of what it found left out`, and the next run starts after it.
- **Bluesky** is never dispatched. The worker listens to Jetstream all the time (`listenToBluesky()` in `src/lib/server/runner/live.ts`) and gives each new post to every workspace with a search it matches that is not paused, scored by Claude, as a find with the site `bluesky`. It reads the searches again once a minute, so a new search is matched within a minute of being saved; posts from before that are not looked for. Reading and scoring run side by side: a matched post waits in memory to be scored and given out, so a slow answer never holds up the stream. While 10,000 wait, no more are read, and a post that waits a minute for room is logged as a failure of the stream.
  - **Its place.** It saves its place in `stream_cursors` every 5 seconds and when it stops: the oldest post still waiting, or else the last one read. It starts again from there, so a post it had not given out yet is read again.
  - **When the stream fails**, `Bluesky listener stopped on a failure; it listens again after a wait` is logged at `error`, and it listens again 30 seconds later from the last event it read. After 5 failures in a row at the same event it logs `Bluesky listener gave up: its stream failed again and again` and the worker stops ([WORKER.md](WORKER.md#how-it-works)).
  - **When a post cannot be given out**, `Bluesky post not given out; it is tried again after a wait` is logged at `error`, and it is tried again every 30 seconds. After 5 failures in a row the post is left out so it does not hold up the rest: its place is saved past it, and `Bluesky post left out: it failed again and again` is logged at `error` with the post's address. When the database does not take that save either, the fault is not the post's: `Bluesky listener gave up: it could not save its place past a post it failed on` is logged, nothing is left out, and the worker stops. A post is never left out because Claude is down, or limits or turns down the app's key: it waits until Claude answers. When Claude limits a workspace's own key, only that workspace waits ([SCORING.md](SCORING.md#when-it-fails)).

## Tests

Hacker News and Mastodon are tested against `src/lib/server/testing/search-stand-in.ts`, a real HTTP server on the test machine, with answers written from each API's documented and observed responses. Bluesky is tested against `src/lib/server/testing/jetstream-stand-in.ts`, a real WebSocket server that sends frames shaped like the live stream's (checked on 21 Dec 2026), closes connections, and refuses or holds upgrades.
