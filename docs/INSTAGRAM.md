# Instagram companies

Finds companies of a kind in a place on Instagram, for a user to contact from their own account. Only Google's results are read, through [PrismCrawl](https://www.prismcrawl.com/google); neither ClientSearch nor PrismCrawl opens Instagram.

- **Words.** `suggestWords()` in `src/lib/server/ai/companies.ts` has Claude suggest up to 8 other words such companies use for themselves, such as "serigrafia" and "DTF" for "estamparia".
- **Search.** `findCompanies()` in `src/lib/server/instagram/search.ts` searches `site:instagram.com <word> <place>` as Google shows it in the place's country, for at most 8 words. It reads up to 3 pages of 10 results for each, all that Google shows to someone not signed in, and stops earlier when Google has no more. Each page is one call.
- **Accounts.** A profile's link names the account, and so does a post's link that starts with a username (`instagram.com/<username>/p/<code>`). Other links name none and are left out, counted in the logs. Each account is kept once, told by its profile when that was found, with the first phone number with an area code and the first email address its results show.
- **Check.** `checkCompanies()` has Claude read each account's title and text, 20 at a time, without contact details and names of people, told whether it names the place, since a town such as Austin is taken out as a name, and keeps the ones of that kind that do not say they are somewhere else. It gives the town an account says it is in.
- **Privacy.** Each call tells PrismCrawl to store neither the query nor the results (`zero_trace`).
- **Failures.** A page that cannot be read fails the whole search, logged at `warn` with how many calls had begun. So does a page none of whose results can be read, or on which no link is on Instagram: Google can give a redirect of its own in place of each link, and those name no account.
