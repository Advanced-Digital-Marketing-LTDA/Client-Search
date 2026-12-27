# Instagram search

`/app/instagram` lists companies found on Instagram, for a user to contact from their own account. `/app/instagram/searches` makes the searches that fill it, each for a kind of company in a place, such as estamparia in Campinas, SP. Only Google's results are read, through [PrismCrawl](https://www.prismcrawl.com/google); neither ClientSearch nor PrismCrawl opens Instagram. The code is in `src/lib/server/instagram`, and only the owner of a workspace sees either page.

It runs on the workspace's `prismcrawl` and `anthropic` keys ([ENVIRONMENT.md](ENVIRONMENT.md#deployment-mode-and-provider-keys)). Searches, runs and lists are kept as map searches are ([MAPS.md](MAPS.md)), in the same tables with the source `instagram`: `map_searches` holds the other words and the country, and `businesses` an account by its username.

## A run

`addInstagramSearch()` or `runAgain()` holds the most credits the run may take and queues an `instagram-search` job, which `runInstagramSearch()` does in one go:

- **Words.** It looks for the kind of company as the user typed it and up to 7 other words. `suggestWords()` in `src/lib/server/ai/companies.ts` has Claude suggest words such companies use for themselves, such as "serigrafia" and "DTF" for "estamparia", and the user edits them.
- **Search.** `findCompanies()` searches `site:instagram.com <word> <place>` as Google shows it in the country picked, for every word at the same time. It reads up to 3 pages of 10 results for each, all that Google shows to someone not signed in, and stops earlier when Google has no more. A page PrismCrawl does not answer with in 60 seconds, or answers with an error of its own, is asked for again, 2 seconds later and once at most for each word. The reading ends after 3 minutes, so Claude's check fits in the 5 minutes of the job.
- **Accounts.** A profile's link names the account, and so does a post's link that starts with a username (`instagram.com/<username>/p/<code>`). Other links name none and are left out, counted in the logs. Each account is kept once, told by its profile when that was found, with the first phone number with an area code and the first email address its results show.
- **Check.** `checkCompanies()` has Claude read the title and text of each account that is not on the workspace's list yet, 20 in a call, without contact details and names of people, told whether it names the place, since a town such as Austin is taken out as a name. It keeps the ones of that kind that do not say they are somewhere else, with the town each says it is in. A company whose town cannot be used, such as a mark for something taken out, is left out and counted in the logs. Accounts it turns down are not kept, so a later run checks them again.
- **Keep.** The pages read are counted on the usage page once Google is read, also when a page fails. A word's pages after one that cannot be read are left out, and the run ends as `partial` with the companies of the rest. The companies, the charge and the end of the run are stored in one transaction. What an account showed in an earlier search stays where a later one shows no name, contact or town.

## Credits

Each page of results that can be used takes 1 credit on the app's keys, so a word takes up to 3. The check and the suggested words take none. Lifetime plans and self-hosted servers run on their own keys and take none. A run that does not finish keeps no company and takes none. Automatic top-up does not count what is only held.

## Failures

A page that cannot be read ends its word, logged at `warn`: PrismCrawl gave none after one more try, refused the call, the 3 minutes were over, or none of its results can be read. So does a page on which no link is on Instagram: Google can give a redirect of its own in place of each link, and those name no account. The other words go on. A key PrismCrawl refuses stops them all. A run ends as:

- `done`: every page was read.
- `partial`: some words were not all read. The companies of the rest are kept and charged.
- `key-refused`: PrismCrawl or Claude turned down a key, its account or the model, or a key is gone or cannot be read.
- `failed`: no result could be read, or Claude or the database failed.
- `lost`: the server stopped.

Each call tells PrismCrawl to store neither the query nor the results (`zero_trace`).
