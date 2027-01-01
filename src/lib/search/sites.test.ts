import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { callFor, onFilter, platformName, PLATFORMS, SITE_IDS, SITES, siteOf, siteOfFilter, type SiteId } from './sites.js';

const everySite = SITE_IDS.filter(id => id !== 'web');
const label = fc.stringMatching(/^[a-z0-9]{1,12}$/);

describe('callFor', () => {
  it.each([[1, 'site'], [2, 'platform'], [20, 'platform'], [null, 'all']] as const)('of a provider that takes %s sites in one call, says a call covers: %s', (sitesPerCall, covers) => {
    expect(callFor({ sitesPerCall, paths: true })).toBe(covers);
  });
});

describe('platformName', () => {
  it('names a platform as the filter does', () => {
    for (const { id, name } of PLATFORMS) expect(platformName(id)).toBe(name);
    expect([platformName('jobBoards'), platformName('hackernews')]).toEqual(['Job and gig boards', 'Hacker News']);
  });

  it('refuses a platform it does not know', () => {
    for (const unknown of ['', 'JobBoards', 'constructor']) expect(() => platformName(unknown)).toThrow(`Unknown platform: ${unknown}`);
  });
});

describe('siteOf', () => {
  it('puts a link from each row of the scope’s sites table on that row', () => {
    const links: [string, SiteId][] = [
      ['https://www.reddit.com/r/smallbusiness/comments/abc/need_a_web_designer/', 'reddit'],
      ['https://old.reddit.com/r/forhire/comments/def/', 'reddit'],
      ['https://x.com/someone/status/1870000000000000000', 'x'],
      ['https://www.upwork.com/freelance-jobs/apply/Shopify-Developer_~0123/', 'upwork'],
      ['https://www.indeed.com/viewjob?jk=30a49044c76c796e', 'indeed'],
      ['https://br.indeed.com/viewjob?jk=3fb734407a09f2f3', 'indeed'],
      ['https://weworkremotely.com/remote-jobs/acme-designer', 'jobBoards'],
      ['https://remoteok.com/remote-jobs/123', 'jobBoards'],
      ['https://remotive.com/remote-jobs/design/456', 'jobBoards'],
      ['https://www.freelancer.com/projects/website-design/789', 'jobBoards'],
      ['https://www.peopleperhour.com/freelance-jobs/design/logo-123', 'jobBoards'],
      ['https://www.quora.com/Where-can-I-hire-a-pool-builder', 'forums'],
      ['https://www.indiehackers.com/post/looking-for-a-developer-abc', 'forums'],
      ['https://www.facebook.com/groups/123456/posts/789/', 'facebookGroups'],
      ['https://www.linkedin.com/posts/someone_hiring-activity-123', 'linkedin'],
      ['https://www.linkedin.com/feed/update/urn:li:activity:123/', 'linkedin'],
      ['https://www.instagram.com/p/abc/', 'instagram'],
      ['https://www.instagram.com/someone/reel/def/', 'instagram'],
      ['https://www.threads.com/@someone/post/abc', 'threads'],
      ['https://www.threads.net/@someone/post/abc', 'threads'],
      ['https://example.com/blog/need-help', 'web']
    ];
    for (const [link, site] of links) expect([link, siteOf(new URL(link), SITE_IDS)]).toEqual([link, site]);
  });

  it('leaves out Facebook and LinkedIn pages that are not group posts or posts', () => {
    expect(siteOf(new URL('https://www.facebook.com/somepage/posts/1'), ['facebookGroups'])).toBeNull();
    expect(siteOf(new URL('https://www.linkedin.com/jobs/view/1'), ['linkedin'])).toBeNull();
  });

  it('leaves out Indeed pages that are not one job ad, such as lists of jobs and career advice', () => {
    for (const page of ['https://www.indeed.com/q-web-designer-contract-jobs.html', 'https://es.indeed.com/jobs?q=dise%C3%B1ador', 'https://www.indeed.com/cmp/Acme', 'https://www.indeed.com/viewjobs?jk=30a49044c76c796e', 'https://www.indeed.com/career-advice/finding-a-job/web-designer']) expect([page, siteOf(new URL(page), ['indeed'])]).toEqual([page, null]);
  });

  it('names the platform a link is on when it or the open web is picked, the open web for a link on none, and null otherwise', () => {
    const link = new URL('https://www.reddit.com/r/forhire/');
    expect(siteOf(link, ['web', 'reddit'])).toBe('reddit');
    expect(siteOf(link, ['web'])).toBe('reddit');
    expect(siteOf(new URL('https://www.facebook.com/somepage/posts/1'), ['web'])).toBe('web');
    expect(siteOf(link, ['x'])).toBeNull();
    expect(siteOf(new URL('https://example.com/'), ['x', 'web'])).toBe('web');
    expect(siteOf(new URL('https://example.com/'), ['x'])).toBeNull();
  });
});

describe('siteOfFilter', () => {
  it('names the site each of a call’s filters is of, a subreddit’s as Reddit', async () => {
    for (const id of everySite) for (const filter of SITES[id].filters) expect(siteOfFilter(filter)).toBe(id);
    await fc.assert(
      fc.property(label, name => {
        expect(siteOfFilter({ domain: 'reddit.com', path: `/r/${name}/` })).toBe('reddit');
      })
    );
  });
});

describe('onFilter', () => {
  it('matches a filter’s domain and any subdomain of it, under its path', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...everySite.flatMap(id => SITES[id].filters)), fc.option(label, { nil: null }), label, (filter, sub, rest) => {
        const host = sub === null ? filter.domain : `${sub}.${filter.domain}`;
        expect(onFilter(new URL(`https://${host}${filter.path ?? ''}/${rest}`), filter)).toBe(true);
        expect(onFilter(new URL(`https://${host}${filter.path ?? ''}`), filter)).toBe(true);
      })
    );
  });

  it('refuses a domain that only ends with the filter’s name, one that only starts with it, and a path outside the filter’s', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...everySite.flatMap(id => SITES[id].filters)), label, (filter, extra) => {
        expect(onFilter(new URL(`https://${extra}${filter.domain}${filter.path ?? '/'}`), filter)).toBe(false);
        expect(onFilter(new URL(`https://${filter.domain}.${extra}.example${filter.path ?? '/'}`), filter)).toBe(false);
      })
    );
    expect(onFilter(new URL('https://facebook.com/marketplace/'), { domain: 'facebook.com', path: '/groups/' })).toBe(false);
    expect(onFilter(new URL('https://facebook.com/x/groups/'), { domain: 'facebook.com', path: '/groups/' })).toBe(false);
  });
});
