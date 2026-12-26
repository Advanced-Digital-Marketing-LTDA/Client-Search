import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { communityKey, communityOf, isIn, isPlatform, platformOf } from './communities.js';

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
    ['https://www.instagram.com/p/1/', 'instagram', 'instagram.com'],
    ['https://bsky.app/profile/ana/post/1', 'bluesky', 'bsky.app'],
    ['https://news.ycombinator.com/item?id=1', 'hackernews', 'news.ycombinator.com'],
    ['https://travel.quora.com/a-question', 'forums', 'quora.com'],
    ['https://www.indiehackers.com/post/1', 'forums', 'indiehackers.com'],
    ['https://mastodon.example/@ana/1', 'mastodon', 'mastodon.example'],
    ['https://www.facebook.com/groups/Pool.Owners/posts/4', 'facebookGroups', 'facebook.com/groups/pool.owners'],
    // A pitch is expected here.
    ['https://www.linkedin.com/jobs/view/123', 'web', null],
    ['https://news.ycombinator.com/jobs', 'web', null],
    ['https://x.com/jobs/123', 'web', null],
    // Of users and questions whose names start like that, not job ads.
    ['https://x.com/jobsana/status/1', 'x', 'x.com'],
    ['https://x.com/jobs/status/1', 'x', 'x.com'],
    ['https://www.quora.com/jobs-for-pool-builders', 'forums', 'quora.com'],
    ['https://www.upwork.com/jobs/1', 'upwork', null],
    ['https://www.indeed.com/viewjob?jk=30a49044c76c796e', 'indeed', null],
    ['https://weworkremotely.com/remote-jobs/1', 'jobBoards', null],
    ['https://mastodon.example/@ana/1', 'web', null],
    ['https://www.reddit.com/user/ana/comments/1', 'reddit', null],
    ['https://www.reddit.com/r/', 'reddit', null],
    // Known sites are no Mastodon servers, also when a post was found on one.
    ['https://reddit.com/user/ana', 'mastodon', null],
    ['https://www.facebook.com/ana', 'mastodon', null],
    // A user's own page, and what no group is called.
    ['https://www.reddit.com/r/u_ana/comments/1', 'reddit', null],
    ['https://www.reddit.com/r/U_Ana/comments/1', 'reddit', null],
    [`https://www.reddit.com/r/${'a'.repeat(101)}`, 'reddit', null],
    ['https://www.reddit.com/r/%00/comments/1', 'reddit', null],
    ['https://www.facebook.com/ana/posts/r/groups/1', 'web', null],
    ['https://notreddit.com/r/pools', 'web', null]
  ])('of %s found on %s is %s', (url, site, key) => {
    expect(communityKey({ url, site })).toBe(key);
  });
});

describe('isIn', () => {
  it.each([
    ['reddit.com/r/pools', 'https://old.reddit.com/r/Pools/comments/1', true],
    ['reddit.com/r/pools', 'https://www.reddit.com/r/poolside/comments/1', false],
    ['linkedin.com', 'https://www.linkedin.com/groups/9/', false],
    ['x.com', 'https://twitter.com/ana/status/1', true],
    ['mastodon.example', 'https://mastodon.example/@ana/1', true],
    ['mastodon.example', 'https://other.example/@ana/1', false]
  ])('of %s and %s is %s', (key, url, inside) => {
    expect(isIn(key, url)).toBe(inside);
  });
});

describe('platformOf', () => {
  it.each([
    ['reddit.com/r/pools', 'reddit.com/r/pools', 'r/pools'],
    ['facebook.com/groups/123', 'facebook.com', 'Facebook'],
    ['linkedin.com/groups/9', 'linkedin.com', 'LinkedIn'],
    ['linkedin.com', 'linkedin.com', 'LinkedIn'],
    ['x.com', 'x.com', 'X'],
    ['news.ycombinator.com', 'news.ycombinator.com', 'Hacker News'],
    ['mastodon.example', 'mastodon', 'Mastodon'],
    ['other.example', 'mastodon', 'Mastodon']
  ])('of %s is %s', (community, key, name) => {
    expect(platformOf(community)).toEqual({ key, name });
  });
});

describe('isPlatform', () => {
  it('takes the platform of every community a post can be in', async () => {
    const group = fc.string({ unit: fc.constantFrom(...'abcXYZ019_-.'), minLength: 1, maxLength: 21 });
    const whole = fc.constantFrom('x.com', 'twitter.com', 'linkedin.com', 'instagram.com', 'threads.net', 'bsky.app', 'news.ycombinator.com', 'quora.com', 'indiehackers.com', 'mastodon.example').map(host => `https://${host}/a`);
    const grouped = fc.tuple(fc.constantFrom('reddit.com/r', 'facebook.com/groups', 'linkedin.com/groups'), group).map(([start, name]) => `https://www.${start}/${name}/`);
    await fc.assert(fc.property(fc.oneof(whole, grouped), url => {
      const key = communityKey({ url, site: 'mastodon' });
      fc.pre(key !== null);
      expect(isPlatform(platformOf(key!).key)).toBe(true);
    }));
  });
});

describe('communityOf', () => {
  it.each([
    ['reddit.com/r/pools', { name: 'r/pools', url: 'https://www.reddit.com/r/pools/', rulesUrl: 'https://www.reddit.com/r/pools/about/rules/', ratio: 9, filter: { domain: 'reddit.com', path: '/r/pools/' }, group: 'pools' }],
    ['facebook.com/groups/123', { name: 'Facebook group 123', url: 'https://www.facebook.com/groups/123/', rulesUrl: 'https://www.facebook.com/groups/123/about/', ratio: 5, filter: { domain: 'facebook.com', path: '/groups/123/' }, group: '123' }],
    ['linkedin.com/groups/9', { name: 'LinkedIn group 9', url: 'https://www.linkedin.com/groups/9/', rulesUrl: 'https://www.linkedin.com/groups/9/', ratio: 5, filter: { domain: 'linkedin.com', path: '/groups/9/' }, group: '9' }],
    ['x.com', { name: 'X', url: 'https://x.com/', rulesUrl: 'https://help.x.com/en/rules-and-policies/x-rules', ratio: 5, filter: { domain: 'x.com', path: null }, group: null }],
    ['indiehackers.com', { name: 'Indie Hackers', url: 'https://indiehackers.com/', rulesUrl: null, ratio: 5, filter: { domain: 'indiehackers.com', path: null }, group: null }],
    ['mastodon.example', { name: 'mastodon.example', url: 'https://mastodon.example/', rulesUrl: 'https://mastodon.example/about', ratio: 5, filter: { domain: 'mastodon.example', path: null }, group: null }]
  ])('%s is described with its rules and the part of the web it is on', (key, community) => {
    expect(communityOf(key)).toEqual(community);
  });

  it('refuses a key that names none', () => {
    expect(() => communityOf('x.com/r/pools')).toThrow('No community has the key x.com/r/pools');
  });

  it('has an address that is in the same community, for every subreddit', async () => {
    const names = fc.string({ unit: fc.constantFrom(...'abcXYZ019_'), minLength: 1, maxLength: 21 });
    await fc.assert(fc.property(names, name => {
      const key = communityKey({ url: `https://www.reddit.com/r/${name}/comments/1`, site: 'reddit' })!;
      expect(communityKey({ url: communityOf(key).url, site: 'web' })).toBe(key);
    }));
  });
});
