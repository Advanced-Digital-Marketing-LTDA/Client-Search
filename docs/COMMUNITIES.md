# Communities

A community is a place where people expect others to take part before they sell: a subreddit, a Facebook or LinkedIn group, a whole social site or forum without groups (X, LinkedIn, Instagram, Threads, Bluesky, Hacker News, Quora, Indie Hackers) or a Mastodon server. Job boards, marketplaces, the job ads of these sites, a Reddit user's own page and other sites are none. `src/lib/search/communities.ts` tells a post's community by its link alone, except that a Mastodon server is known by the source that found the post, since any address can be one.

- **Joining.** When a run gives a workspace a find, `joinCommunities()` (`src/lib/server/communities.ts`) adds the find's community to the workspace, unless it has it, and records it on the find (`workspace_finds.community_id`). A find from before that column has none.
- **Ratio.** How many ordinary interactions the user wants to make before each sales reply there: 9 on Reddit and 5 elsewhere, until they pick another number from 1 to 50 on `/app/communities`.
- **Replies.** Finds of the community the user marked done.
- **Rules.** Each links to the rules of the subreddit, the group's page or the site's rules. Indie Hackers has no public page of rules, so it has no link. ClientSearch never opens these links itself.
- **How long.** Communities stay until the account is deleted.

## Stealth mode

A switch on `/app/communities`, off until its user turns it on (`workspaces.stealth_since`). While it is on, a find from a community is locked until its user did the community's number of ordinary interactions since their last sales reply there, so the first reply comes after a full set. `locksOf()` tells. A client's page, and the day's message of its sales tasks, say how many ordinary interactions go before the next sales reply in each community where some are locked (`locksOf()`, `ordinaryFirst()`); the page also lists that many posts to answer. A locked find shows how many are done and no reply idea, and none can be written; its post can still be opened, and the find marked done. Marking it done is the sales reply that starts the next count.

## Ordinary posts

`/app/communities/<id>` looks for posts to answer there (`src/lib/server/ordinary.ts`, table `community_posts`):

1. The user says what they can talk about there (`communities.topic`); the field starts with the industry of their business profile.
2. `refreshPosts()` makes one search over the last 7 days, limited to the community's address, on the first service with a key of those listed in `SERVICES`. A service that takes only whole sites searches the site with the group's name in front of the subject; either way only posts of that community are kept. xAI and Gemini are never used, since they are asked for people who want to hire.
3. Claude, with the model the workspace uses for [reading posts](SCORING.md#models), picks the posts the user can answer without selling and writes one sentence on each. No reply ideas are written for them. A post the workspace has already, there or as a find, or that a retention sweep deleted, is left out before Claude is asked. Contact details a sentence still holds are replaced by marks such as `[username]`.

A search takes the credits of one call to that service, as in [SEARCH.md](SEARCH.md). They are held, and `communities.refreshing_at` set, before anything is called; charged with the posts, also when none fits; and given back when the search or Claude fails. A search counts as lost after 3 minutes: another one may start, which first gives back the credits of the lost one, the worker's `lost-post-searches` job, every 5 minutes, gives its credits back, and if it still ends, its posts are not kept, its calls are counted in the usage, and the user is told. One search runs at a time for a community, and a user gets 20 an hour.

When a client's tasks of the day are picked in stealth mode, the worker's `task-posts` job looks a minute later for the posts that replies to all of them take (`ordinaryNeeded()`), in each of their communities (`findTaskPosts()`), on the subject the user gave last and for the same credits. It does not when enough posts wait already, when the user never gave a subject, or when that community was searched in the last 20 hours, so it runs once a day there at most. When the search fails or a key is turned down, the job fails and is tried again (`Ordinary posts not found`, `warn`). When it cannot, for want of credits or a key, the log says why (`Posts not looked for before sales tasks`, `warn`), as the community's page does when the user looks.

"Mark done" records an ordinary action (`actions.post_id`, where a sales action has `find_id`), for a client when the user picks one; the form starts with the client whose sales tasks were in that community last. A client's [report](REPORTS.md) lists it, and once that report is final it cannot be undone. "Not for me" takes a post off the list. A post not marked done is deleted 90 days after it was found; its URL hash goes to `expired_finds`, so no search brings it again.
