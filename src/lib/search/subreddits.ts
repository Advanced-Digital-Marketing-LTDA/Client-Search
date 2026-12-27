/** The most subreddits a search may look in on their own. */
export const MOST_SUBREDDITS = 10;

/** A subreddit's name as Reddit takes it, in lower case. One that starts with u_ is a user's own page. */
const NAME = /^(?!u_)[a-z0-9][a-z0-9_]{1,20}$/;
export const isSubreddit = (name: string) => NAME.test(name);

/** The path a subreddit's posts are under. */
export const subredditPath = (name: string) => `/r/${name}/`;

/** The subreddit a text names, such as localseo, r/localseo or a link to it, in lower case, or null when it names none. */
export function subredditIn(text: string): string | null {
  const name = text.trim().toLowerCase().replace(/^(?:https?:\/\/)?(?:(?:www|old|new)\.)?reddit\.com(?=\/r\/)/, '').replace(/^\/?r\//, '').replace(/\/$/, '');
  return isSubreddit(name) ? name : null;
}
