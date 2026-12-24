# Communities

A community is a place where people expect others to take part before they sell: a subreddit, a Facebook or LinkedIn group, a whole social site or forum without groups (X, LinkedIn, Instagram, Threads, Bluesky, Hacker News, Quora, Indie Hackers) or a Mastodon server. Job boards, marketplaces, the job ads of these sites, a Reddit user's own page and other sites are none. `src/lib/search/communities.ts` tells a post's community by its link alone, except that a Mastodon server is known by the source that found the post, since any address can be one.

- **Joining.** When a run gives a workspace a find, `joinCommunities()` (`src/lib/server/communities.ts`) adds the find's community to the workspace, unless it has it, and records it on the find (`workspace_finds.community_id`). A find from before that column has none.
- **Ratio.** How many ordinary interactions the user wants to make before each sales reply there: 9 on Reddit and 5 elsewhere, until they pick another number from 1 to 50 on `/app/communities`.
- **Replies.** Finds of the community the user marked done.
- **Rules.** Each links to the rules of the subreddit, the group's page or the site's rules. Indie Hackers has no public page of rules, so it has no link. ClientSearch never opens these links itself.
- **How long.** Communities stay until the account is deleted.
