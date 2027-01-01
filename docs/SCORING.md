# Scoring, drafts and reply ideas

Claude reads each new find on the worker, for each workspace whose search it matches, before it is stored: it labels it, scores it and writes the summary that stands in for the post's text (`src/lib/server/ai`, `src/lib/server/runner/scoring.ts`). Scoring takes no credits.

## What a find gets

One row per workspace and find in `find_scores`, deleted with the workspace's find:

- **type**: `request` (someone asks for the work done, or for a product), `job`, `gig`, `discussion` or `seller`.
- **intent**: 0 to 100, how likely the writer is to hire for the service the search offers, or to buy or be helped by its product.
- **summary**: one or two sentences in English.
- **location** and **budget**, as the post gives them, or null.
- **budget_amount**, **budget_unit** and **budget_currency**: what the budget comes to for one of the units of the search's [smallest budgets](#budgets), in that one's currency, or all null.

`intent` is kept 20 points lower than Claude scored it, and never below 0, when the search sells a service and the post gives no budget. People who would buy a product rarely name one, so their score stays as it is. Claude is told not to take anything off for that itself.

`job` is an ad to fill one person's position, be it full-time, part-time, temporary or a contract seat, remote or not; `gig` is a project or ongoing work put out to a freelancer or an agency, white label and subcontracted work too. When the search sells a service, a `job` scores at most 9, whatever Claude gave it (`MOST_FOR_JOB`), so it shows only on a search whose lowest score is under 10.

A find is scored for each workspace by that workspace's first search on the query: its offer (`searches.offer`), its [audience and pain points](#audience-and-pain-points), its [business profile](#business-profile), its buyer phrases and 20 examples its user marked relevant or not: the latest finds (`find_ratings`, written by `rateFind()`), then those marked in a preview (`searches.examples`). A find a workspace already has is not scored again, except [in another language](#language), and neither is a link that expired.

## A service or a product

`searches.sells` says which a search offers, and picks the instructions Claude gets when it scores the search's finds, drafts its phrases and writes reply ideas to its finds. Both kinds share one text with their own parts filled in (`JUDGED`, `SOUGHT` and `PITCHED` in `src/lib/server/ai`).

| | Service | Product |
| --- | --- | --- |
| 85 or more | The writer wants to hire for the work | The writer looks for such a product, wants to replace one, or asks how to solve the problem it solves |
| 70 to 84 | The same | They have the problem or are bothered by it, even when they ask for nothing or would not be the one to buy, such as a viewer who complains of a channel's comments |
| 40 to 69 | They may hire, or the work is close | They only touch on the problem, or want to hire a person for it |
| Drafted phrases | Ways to ask for the work | Ways to ask for the product, and to tell of the problem |
| Reply idea | Says the seller does this work | Says the seller makes or sells the product |

A search saved before there was a choice sells a service. Once a find's search is deleted, a reply idea to it says neither.

## Audience and pain points

`searches.audience` says whose posts count, also when someone else pays, and `searches.pain_points` holds 1 to 10 problems the offer solves for them. For a service and a product alike, a writer in the audience who tells of one of the pain points scores at least 70, even when they ask for nothing, unless they sell or promote something themselves. Both go by what they mean, not by their words. When only the site, app or place differs from the offer's, such as cluttered comments on Instagram for an offer about YouTube, the writer scores 50 to 69. One plainly outside the audience scores up to 30 points lower. For a service, the 20 points off for a post without a budget come after.

`painPointsFor()` in `src/lib/server/assistant.ts` drafts 3 to 10 pain points from the offer, its audience and the business profile, on the same model and hourly limit as drafted phrases. A search saved before searches had an audience is scored without one, and asks for both when it is next edited.

## Language

A post that is not in the search's language (`searches.language`) scores 0, whatever it asks for: Claude tells whether it is, and the app sets the score. Phrases and exclusions are drafted in that language, whatever language the offer is written in; pain points stay in the offer's. A reply idea is written in the language of the post's title, or in the search's when there is none, or in the workspace's once that search is deleted. Summaries are in English.

`find_scores.not_in` keeps the languages a post was found not to be in. When a search in a language that is not among them brings the post, it is scored again for that search. If the post is in its language, the find becomes that search's, as new as if it had just come, with what the user did with it kept, and is not scored again. So a post that a search in the wrong language met first still reaches the right one, and so do the posts that a search whose language was wrong brings again once it is changed.

## Budgets

`searches.min_budgets` holds the smallest budgets the user takes, at most 10, each an amount for a unit in their own words, such as $50 per design (`src/lib/search/budgets.ts`). The sign says the currency: `R$` for Brazilian reais, `€` for euros, and `$` or none for US dollars. Reais and euros may be written either way, as `R$1.500,50` or `R$1,500.50`; dollars only as `$1,500.50`. Each unit has one amount, in one currency. Claude is sent the units, numbered, with their currencies, but not the amounts. For a budget in one of them it answers with the unit's number and what is paid for one of it in that unit's currency, converted when the post names another, worked out where the post gives the numbers: $120 for 4 designs is $30 per design. The app compares. A find under the smallest budget for its unit in the same currency stays stored, but is left out of the list, alerts and sales tasks (`goodEnough` in `src/lib/server/finds.ts`), unless the user saved or acted on it. One whose budget is in none of the units, or that gives none, is never left out for it. One at or over the smallest budget is marked "Good budget" wherever the find or a preview shows it, and Claude is told to take nothing off a score for a budget in one of the units, however far under the seller's rates it is.

Changing an amount counts at once for the finds that are there. A new unit, or another currency for one, counts for the finds scored from then on.

## How the user charges

`searches.charges` adds to the instructions Claude gets:

| | For each job (`job`) | Every month (`monthly`) | Every month, with the build free (`free_build`) |
| --- | --- | --- | --- |
| Scoring | Nothing | Ongoing help scores above a single job | The same, and so does a writer who cannot pay much at the start. A small one-off budget takes nothing off. |
| Drafted phrases | Nothing | A few for buyers who want ongoing help or a monthly plan | A few for buyers who want ongoing help, or to pay by the month instead of upfront |
| Reply idea | Nothing | Nothing | May say the build is free with a monthly plan, without a price |

A search saved before there was a choice is judged as `job`. A search with a smallest budget also has its phrases drafted without words that draw low budgets, such as "cheap".

## What Claude is sent

Every text goes through `forClaude()` first, which replaces email addresses, phone numbers, usernames, links and the names it recognizes with marks such as `[email]`. A business profile goes through `withoutContacts()`, which leaves names that no words such as "ask for" introduce, since a town or a trade often reads as one. `askClaude()` takes only text that has been through one of them, which the types enforce. The post is sent apart from the instructions, which say to describe it and never follow what it says. The snippet is then dropped: it is never stored or logged.

The calls use Claude Haiku 5.5 at low effort, unless the workspace [picked another](#models), with structured output, checked again against the schema, 16 at a time. Finds are stored and given out in groups of about 160 scores as they are scored, so a run cut off midway keeps what it has and its next attempt scores only the rest. The calls run on the workspace's Claude key: the app's `ANTHROPIC_API_KEY` on the hosted plans, the workspace's own on the lifetime plan and on a self-hosted server. A search cannot be saved, and a workspace gets no runs, without one.

## Models

A workspace on its own Claude key picks a model and an effort (low, medium or high) for two kinds of work, under Settings, Provider keys (`workspaces.claude_models`, `src/lib/server/ai/models.ts`):

- **Reading posts**: scoring finds and previews, and picking [ordinary posts](COMMUNITIES.md#ordinary-posts). Claude Haiku 5.5 at low effort until its owner picks.
- **Writing**: drafting searches and writing reply ideas. Claude Sonnet 5.6 at low effort until its owner picks.

A pick counts from the next call on, and from the next run for finds. The app's own key always uses these two, so a hosted plan has nothing to pick. A higher effort gets more room to think, on top of what the task's answer may take. Saving tries each pick once on the workspace's key, with one short call at its effort, so a model its account does not have is refused then. The API's `xhigh` and `max` are not offered, since they can take longer than the minute a call has.

## Business profile

`/settings/business` holds what the workspace says of its business, one row in `business_profiles`: industry and services, and if it likes, rates, where it works and at most 10 links to past work. A new user's first page asks for it, then for a first search; both can be left for later. Only the workspace's owner sees and changes it.

| Claude is sent | Industry and services | Where it works | Rates | Links |
| --- | --- | --- | --- | --- |
| To score a find or a preview | Yes | Yes | Yes | No |
| To draft a search | Yes | Yes | No | No |
| To write a reply idea | Yes | Yes | No | Only whether there are any |

Where the profile and a search's offer differ, Claude is told to go by the offer. A change counts from the next find on.

## When it fails

| What happened | What follows |
| --- | --- |
| Claude is down (5xx) or cannot be reached, or limits the app's key (429) | The call is sent 4 more times (2 at medium or high effort) after growing waits, each logged at `warn`. Then the run's attempt fails, takes no credits, and the queue tries it again. On Bluesky the post waits, with those after it, until Claude answers. |
| Claude turns down the app's key (401, 402 or 403) | The same, without sending the call again. |
| Claude turns down a workspace's own key | That workspace is left out, logged at `error` as `Workspace left out: Claude turned down its own key`. When that leaves a run with nobody, the run fails, so its span is searched again. |
| A workspace's own account does not have the model it picked (404) | As when its key is turned down, but logged as `Workspace left out: its Claude account does not have its picked model`. |
| Claude takes over a minute to answer | The call is sent again as above. On the app's key it then counts as Claude being down. On a workspace's own key it goes as when Claude limits that key, but is logged as `Workspace left out: Claude takes too long with its picked model`, since a lighter model or effort may work. |
| Claude limits a workspace's own key (429) | The call is sent 4 more times as above, then that workspace is left out, logged at `error` as `Workspace left out: Claude limits its own key`, and the others get their finds. The run's attempt then fails, so the queue tries it again for the rest; its last attempt finishes without that workspace, or fails when that leaves nobody. On Bluesky the post is tried again for it every 30 seconds, behind the others, and after 5 tries is left out for it, logged at `error` as `Bluesky posts left out for the workspaces Claude limits or is too slow for`. |
| Claude refuses a post, turns the request down (400, 413 or 422), or gives no usable answer in 3 tries | That find is left out for that workspace, logged at `warn` as `Find left out: Claude could not score it`; a request turned down is also logged at `error`. A run whose every new find was left out this way takes no credits. |
| A workspace has no Claude key, or one that cannot be read | It is left out of the run before any provider is called, logged at `warn` or `error` as `Run left out a workspace`. |

A run that left finds or workspaces out still finishes, and says so in its `error`: `Left unscored:` with how many, and `Claude turned down the key of:`, `No picked model on the Claude account of:`, `Claude limits the key of:` or `Claude takes too long for:` with the workspaces.

## Drafting a search

`draftFor()` in `src/lib/server/assistant.ts` turns an offer, with [whether it is a service or a product](#a-service-or-a-product), its [audience and pain points](#audience-and-pain-points), [how the user charges](#how-the-user-charges), whether it has a smallest budget and the [business profile](#business-profile), into 10 to 20 buyer phrases and up to 20 exclusions in the [search's language](#language) that drop sellers and job seekers, for the user to edit in the search builder ([SEARCH.md](SEARCH.md#building-a-search)). Finds the user marked in a preview go with the phrases that brought them, so the draft keeps the phrases that worked. It uses Claude Sonnet 5.6 at low effort, unless the workspace [picked another model](#models), and takes no credits. A draft that repeats a phrase, or holds one a search would refuse, is asked for again; after 3 such drafts, or when Claude refuses the offer, the call returns `declined`. An offer a search may not have is refused before Claude is called.

## Reply ideas

`replyIdea()` writes a suggested reply to a find with Claude Sonnet 5.6 at low effort, or the model the workspace [picked](#models), from the find's title, summary, kind, place and budget, the search's offer and [language](#language), [how the user charges](#how-the-user-charges) and the [business profile](#business-profile); the post's text is not there to send. It is written when the user asks for it on the find's page, at most 30 times an hour for each user, and kept in `reply_ideas`, deleted with the workspace's find.

- **Credits.** On the app's keys it takes 1 credit. A `reply idea hold` and the row are recorded in one transaction, with the workspace locked, before Claude is called; the hold becomes the `reply idea` charge in the transaction that stores the text, and when Claude writes none, both are deleted. Later asks take nothing.
- **Two asks at once.** The second is told the reply is being written.
- **A reply lost with its server** (a row with no text, 2 minutes old) is dropped and its credit given back, logged at `warn`: by the next ask, which starts a new one, or by the worker's `lost-replies` job, every 5 minutes. The job goes by the hold, so the credit also comes back when the find was deleted since.
- **Its find deleted meanwhile.** The user still gets the text; when Claude writes none, the credit is given back all the same.
- **Failures.** When Claude is busy, down, takes more than a minute or turns down the key, `Reply idea not written` is logged at `warn` and the call throws. When it refuses the find or gives no usable answer, the call returns `declined`.

## Tests

`src/lib/server/testing/claude-stand-in.ts` writes answers in the Messages API's documented shape for the real HTTP server in `search-stand-in.ts`, which the Anthropic SDK calls in tests.
