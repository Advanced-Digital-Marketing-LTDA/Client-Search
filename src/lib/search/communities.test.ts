import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { communityKey, communityOf } from './communities.js';
import { onFilter } from './sites.js';

describe('communityKey', () => {
  it.each([
    ['https://www.reddit.com/r/Pools/comments/1/x', 'reddit', 'reddit.com/r/pools'],
    ['https://old.reddit.com/r/pools', 'web', 'reddit.com/r/pools'],
    ['https://www.facebook.com/groups/123/posts/4', 'facebookGroups', 'facebook.com/groups/123'],
    ['https://www.linkedin.com/groups/9/', 'web', 'linkedin.com/groups/9'],
    ['https://www.linkedin.com/posts/ana_pools-1', 'linkedin', 'linkedin.com'],
    ['https://x.com/ana/status/1', 'x', 'x.com'],
    ['https://twitter.com/ana/status/1', 'web', 'x.com'],
    ['https://www.threads.net/@ana/post/1', 'threads', 'threads.com'],
    ['https://www.instagram.com/p/1/', 'web', 'instagram.com'],
    ['https://bsky.app/profile/ana/post/1', 'bluesky', 'bsky.app'],
    ['https://news.ycombinator.com/item?id=1', 'hackernews', 'news.ycombinator.com'],
    ['https://travel.quora.com/a-question', 'forums', 'quora.com'],
    ['https://www.indiehackers.com/post/1', 'forums', 'indiehackers.com'],
    ['https://mastodon.example/@ana/1', 'mastodon', 'mastodon.example'],
    // A pitch is expected here.
    ['https://www.upwork.com/jobs/1', 'upwork', null],
    ['https://weworkremotely.com/remote-jobs/1', 'jobBoards', null],
    ['https://mastodon.example/@ana/1', 'web', null],
    ['https://www.reddit.com/user/ana/comments/1', 'reddit', null],
    ['https://www.reddit.com/r/', 'reddit', null],
    ['https://www.facebook.com/ana/posts/r/groups/1', 'web', null],
    ['https://notreddit.com/r/pools', 'web', null]
  ])('of %s found on %s is %s', (url, site, key) => {
    expect(communityKey({ url, site })).toBe(key);
  });
});

describe('communityOf', () => {
  it.each([
    ['reddit.com/r/pools', { name: 'r/pools', url: 'https://www.reddit.com/r/pools/', rulesUrl: 'https://www.reddit.com/r/pools/about/rules/', filter: { domain: 'reddit.com', path: '/r/pools/' }, ratio: 9 }],
    ['facebook.com/groups/123', { name: 'Facebook group 123', url: 'https://www.facebook.com/groups/123/', rulesUrl: 'https://www.facebook.com/groups/123/about/', filter: { domain: 'facebook.com', path: '/groups/123/' }, ratio: 5 }],
    ['linkedin.com/groups/9', { name: 'LinkedIn group 9', url: 'https://www.linkedin.com/groups/9/', rulesUrl: 'https://www.linkedin.com/groups/9/', filter: { domain: 'linkedin.com', path: '/groups/9/' }, ratio: 5 }],
    ['x.com', { name: 'X', url: 'https://x.com/', rulesUrl: 'https://help.x.com/en/rules-and-policies/x-rules', filter: { domain: 'x.com', path: null }, ratio: 5 }],
    ['indiehackers.com', { name: 'Indie Hackers', url: 'https://indiehackers.com/', rulesUrl: null, filter: { domain: 'indiehackers.com', path: null }, ratio: 5 }],
    ['mastodon.example', { name: 'mastodon.example', url: 'https://mastodon.example/', rulesUrl: 'https://mastodon.example/about', filter: { domain: 'mastodon.example', path: null }, ratio: 5 }]
  ])('%s is described with its rules and the part of the web it is on', (key, community) => {
    expect(communityOf(key)).toEqual(community);
  });

  it('refuses a key that names none', () => {
    expect(() => communityOf('x.com/r/pools')).toThrow('No community has the key x.com/r/pools');
  });

  it('finds every subreddit’s own posts on its part of the web, and gives them its key', async () => {
    const letters = fc.string({ unit: fc.constantFrom(...'abcXYZ019_'), minLength: 1, maxLength: 21 });
    await fc.assert(fc.property(letters, letters, (name, post) => {
      const key = communityKey({ url: `https://www.reddit.com/r/${name}/comments/${post}`, site: 'reddit' })!;
      const { url, filter } = communityOf(key);
      expect(communityKey({ url, site: 'web' })).toBe(key);
      expect(onFilter(new URL(`https://www.reddit.com/r/${name.toLowerCase()}/comments/${post}`), filter)).toBe(true);
    }));
  });
});
