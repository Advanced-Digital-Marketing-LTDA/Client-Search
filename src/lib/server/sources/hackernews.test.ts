import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { monthsOf, searchHackerNews, THREAD_GRACE_MS, threadTitle } from './hackernews.js';
import type { SourceContext, SourceQuery } from './source.js';

const now = new Date('2026-12-21T15:30:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const seconds = (time: Date) => Math.floor(time.getTime() / 1000);
const PATH = '/api/v1/search_by_date';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const contextOf = (logs: CapturedLogs = captureLogs(), at = now): SourceContext => ({
  logger: logs.logger,
  endpoints: { hackernews: `${standIn.origin}${PATH}`, mastodon: [], jetstream: 'ws://127.0.0.1:1/' },
  signal: new AbortController().signal,
  timeoutMs: 2_000,
  now: at
});
const query = (overrides: Partial<SourceQuery> = {}): SourceQuery => ({ text: 'need a pool builder', language: 'en', exclusions: [], since: ago(6 * HOUR_MS), until: null, ...overrides });
const answer = (hits: unknown[], nbHits = hits.length) => standIn.answer(PATH, { body: { hits, nbHits, page: 0, nbPages: 1, hitsPerPage: 1000 } });
const sent = (from: number) => standIn.received().slice(from).map(request => Object.fromEntries(request.query));
const DECEMBER = 'Ask HN: Freelancer? Seeking freelancer? (December 2026)';
const story = (id: string, at: Date, title: string, extra: object = {}) => ({ objectID: id, created_at_i: seconds(at), title, author: 'a', points: 3, story_text: null, _tags: ['story'], ...extra });
const comment = (id: string, at: Date, text: string, extra: object = {}) => ({ objectID: id, created_at_i: seconds(at), comment_text: text, story_title: 'Ask HN: Pools?', parent_id: 1, story_id: 1, _tags: ['comment'], ...extra });

describe('searchHackerNews', () => {
  it('searches stories and comments in the span, and reads each that holds every word of the phrase as a find on its Hacker News page', async () => {
    const before = standIn.received().length;
    answer([
      story('101', ago(HOUR_MS), 'Ask HN: Need a pool builder in Austin', { story_text: '<p>Quotes &amp; ideas?' }),
      comment('102', ago(2 * HOUR_MS), 'We <i>need</i> a pool builder.<p>Budget 40k'),
      story('103', ago(3 * HOUR_MS), 'Show HN: Need a pool builder for agencies'),
      { objectID: 'x', created_at_i: seconds(ago(HOUR_MS)) },
      story('104', ago(3 * HOUR_MS), 'Ask HN: pools', { title: null, story_title: null }),
      story('105', ago(3 * HOUR_MS), 'Ask HN: Need pools built?', { story_text: 'A builder, maybe.' }),
      story('106', ago(4 * HOUR_MS), 'Ask HN: Need a builder', { story_text: 'For a pool in Austin' }),
      story('107', ago(5 * HOUR_MS), 'Need a pool builder'),
      comment('108', ago(5 * HOUR_MS), 'Budget 40k', { story_title: 'Ask HN: Need a pool builder' })
    ]);
    answer([story('500', new Date('2026-12-01T16:01:59Z'), DECEMBER, { num_comments: 20 })]);
    answer([]);
    const logs = captureLogs();
    const outcome = await searchHackerNews(contextOf(logs), query({ exclusions: ['for agencies'] }));
    expect(outcome).toEqual({
      finds: [
        { url: 'https://news.ycombinator.com/item?id=101', title: 'Ask HN: Need a pool builder in Austin', snippet: 'Quotes & ideas?', published: { at: new Date(seconds(ago(HOUR_MS)) * 1000), precision: 'time' }, source: 'hackernews' },
        { url: 'https://news.ycombinator.com/item?id=102', title: 'Ask HN: Pools?', snippet: 'We need a pool builder.\nBudget 40k', published: { at: new Date(seconds(ago(2 * HOUR_MS)) * 1000), precision: 'time' }, source: 'hackernews' },
        { url: 'https://news.ycombinator.com/item?id=106', title: 'Ask HN: Need a builder', snippet: 'For a pool in Austin', published: { at: new Date(seconds(ago(4 * HOUR_MS)) * 1000), precision: 'time' }, source: 'hackernews' },
        { url: 'https://news.ycombinator.com/item?id=107', title: 'Need a pool builder', snippet: '', published: { at: new Date(seconds(ago(5 * HOUR_MS)) * 1000), precision: 'time' }, source: 'hackernews' }
      ],
      failures: []
    });
    expect(sent(before)).toEqual([
      { query: 'need a pool builder', tags: '(story,comment)', numericFilters: `created_at_i>=${seconds(ago(6 * HOUR_MS))},created_at_i<=${seconds(now)}`, hitsPerPage: '1000' },
      { query: 'Freelancer Seeking freelancer', tags: 'story', numericFilters: `created_at_i>=${seconds(new Date('2026-12-01T00:00:00Z'))},created_at_i<=${seconds(now)}`, hitsPerPage: '1000' },
      { tags: 'comment,story_500', numericFilters: `created_at_i>=${seconds(ago(6 * HOUR_MS))},created_at_i<=${seconds(now)}`, hitsPerPage: '1000' }
    ]);
    expect(standIn.received().at(-1)).toMatchObject({ method: 'GET', headers: { accept: 'application/json' } });
    expect(logs.lines()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: 40, msg: 'Free source results left out', source: 'hackernews', skipped: 1 }),
        expect.objectContaining({ level: 20, msg: 'Free source search finished', source: 'hackernews', finds: 4, threads: 1, skipped: 1, unmatched: 3, leftOut: 1 })
      ])
    );
  });

  it('keeps every top-level SEEKING FREELANCER comment in the busiest thread of each month, whatever its words', async () => {
    const before = standIn.received().length;
    const since = new Date('2026-11-30T12:00:00Z');
    answer([]);
    answer([
      story('501', new Date('2026-12-01T13:00:00Z'), DECEMBER, { num_comments: 2 }),
      story('500', new Date('2026-12-01T16:01:59Z'), DECEMBER, { num_comments: 20 }),
      story('503', new Date('2026-12-01T14:00:00Z'), DECEMBER, { num_comments: 5 }),
      story('502', new Date('2026-12-02T10:00:00Z'), 'Ask HN: Freelancer? Seeking freelancer? (December 2026) – part 2', { num_comments: 90 }),
      story('400', new Date('2026-11-02T16:02:19Z'), 'Ask HN: Freelancer? Seeking freelancer? (November 2026)', { num_comments: 22 })
    ]);
    answer([
      comment('601', ago(HOUR_MS), '<p>SEEKING FREELANCER | Remote<p>Brand designer for a pool company', { parent_id: 400, story_id: 400, story_title: 'Ask HN: Freelancer? Seeking freelancer? (November 2026)' })
    ]);
    answer([
      comment('701', ago(HOUR_MS), 'SEEKING FREELANCER | NYC | Shopify developer', { parent_id: 500, story_id: 500, story_title: DECEMBER }),
      comment('702', ago(HOUR_MS), 'SEEKING WORK | Remote | Shopify developer', { parent_id: 500, story_id: 500, story_title: DECEMBER }),
      comment('703', ago(HOUR_MS), 'SEEKING FREELANCER too, ask me', { parent_id: 701, story_id: 500, story_title: DECEMBER }),
      comment('704', ago(HOUR_MS), 'seeking freelancer: agency only', { parent_id: 500, story_id: 500, story_title: DECEMBER }),
      comment('705', ago(HOUR_MS), 'We are SEEKING FREELANCER help', { parent_id: 500, story_id: 500, story_title: DECEMBER }),
      comment('706', ago(HOUR_MS), 'SEEKING FREELANCER', { parent_id: 500, story_id: 500, story_title: DECEMBER, comment_text: null })
    ]);
    const logs = captureLogs();
    // A comment's title is its thread's, so a phrase to leave out is looked for in the comment alone.
    const outcome = await searchHackerNews(contextOf(logs), query({ text: 'pool builder', exclusions: ['agency only', 'ask hn'], since }));
    expect(logs.lines().filter(line => line.level === 40)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Free source search finished', finds: 2, unmatched: 0, leftOut: 1 }));
    expect(outcome.finds.map(find => [find.url, find.title, find.snippet])).toEqual([
      ['https://news.ycombinator.com/item?id=601', 'Ask HN: Freelancer? Seeking freelancer? (November 2026)', 'SEEKING FREELANCER | Remote\nBrand designer for a pool company'],
      ['https://news.ycombinator.com/item?id=701', DECEMBER, 'SEEKING FREELANCER | NYC | Shopify developer']
    ]);
    const span = `created_at_i>=${seconds(since)},created_at_i<=${seconds(now)}`;
    expect(sent(before).slice(1)).toEqual([
      { query: 'Freelancer Seeking freelancer', tags: 'story', numericFilters: `created_at_i>=${seconds(new Date('2026-11-01T00:00:00Z'))},created_at_i<=${seconds(now)}`, hitsPerPage: '1000' },
      { tags: 'comment,story_400', numericFilters: span, hitsPerPage: '1000' },
      { tags: 'comment,story_500', numericFilters: span, hitsPerPage: '1000' }
    ]);
  });

  it.each(['es', 'pt'] as const)('leaves the freelancer threads, which are in English, out of a search in %s', async language => {
    const before = standIn.received().length;
    answer([comment('901', ago(HOUR_MS), 'Preciso de pool builder', {})]);
    const outcome = await searchHackerNews(contextOf(), query({ language, text: 'pool builder' }));
    expect(outcome).toMatchObject({ finds: [{ url: 'https://news.ycombinator.com/item?id=901' }], failures: [] });
    expect(sent(before)).toEqual([{ query: 'pool builder', tags: '(story,comment)', numericFilters: `created_at_i>=${seconds(ago(6 * HOUR_MS))},created_at_i<=${seconds(now)}`, hitsPerPage: '1000' }]);
  });

  it('keeps a find once when the search and the thread both bring it', async () => {
    const seeking = comment('801', ago(HOUR_MS), 'SEEKING FREELANCER | pool builder', { parent_id: 500, story_id: 500, story_title: DECEMBER });
    answer([seeking]);
    answer([story('500', new Date('2026-12-01T16:01:59Z'), DECEMBER, { num_comments: 20 })]);
    answer([seeking]);
    const outcome = await searchHackerNews(contextOf(), query({ text: 'pool builder' }));
    expect(outcome.finds.map(find => find.url)).toEqual(['https://news.ycombinator.com/item?id=801']);
  });

  it('logs a month whose thread is not up yet, and a search cut short at the most Algolia returns', async () => {
    const early = new Date(Date.UTC(2026, 11, 1) + THREAD_GRACE_MS - 1);
    answer([story('101', new Date(early.getTime() - HOUR_MS), 'Ask HN: Need a pool builder')], 1500);
    answer([story('400', new Date('2026-11-02T16:02:19Z'), 'Ask HN: Freelancer? Seeking freelancer? (November 2026)', { num_comments: 22 })]);
    const logs = captureLogs();
    const outcome = await searchHackerNews(contextOf(logs, early), query({ since: new Date(early.getTime() - 2 * HOUR_MS) }));
    expect(outcome).toMatchObject({ finds: [{ url: 'https://news.ycombinator.com/item?id=101' }], failures: [{ at: 'search', error: { message: 'Hacker News matched 1500 hits and sent 1' } }] });
    expect(outcome.failures).toHaveLength(1);
    expect(logs.lines()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: 40, msg: 'Free source results cut short', source: 'hackernews', call: 'search', matched: 1500, returned: 1 }),
        expect.objectContaining({ level: 40, msg: 'Hacker News freelancer thread not up yet', source: 'hackernews', title: DECEMBER })
      ])
    );
    expect(logs.lines().some(line => line.msg === 'Free source results cut short' && line.call === 'threads')).toBe(false);
  });

  it('fails, logged, a month past its first days with no thread, and keeps the other finds', async () => {
    const late = new Date(Date.UTC(2026, 11, 1) + THREAD_GRACE_MS);
    answer([story('101', new Date(late.getTime() - HOUR_MS), 'Ask HN: Need a pool builder')]);
    answer([]);
    const logs = captureLogs();
    const outcome = await searchHackerNews(contextOf(logs, late), query({ since: new Date(late.getTime() - 2 * HOUR_MS) }));
    expect(outcome).toMatchObject({ finds: [{ url: 'https://news.ycombinator.com/item?id=101' }], failures: [{ at: DECEMBER, error: { message: `Hacker News has no thread titled “${DECEMBER}”` } }] });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Hacker News freelancer thread not found', source: 'hackernews', title: DECEMBER }));
  });

  it('leaves out a find whose own title or text holds any phrase to leave out, in any styled form', async () => {
    answer([
      story('201', ago(HOUR_MS), '𝗡𝗲𝗲𝗱 𝗮 𝗽𝗼𝗼𝗹 𝗯𝘂𝗶𝗹𝗱𝗲𝗿 (𝗔𝗚𝗘𝗡𝗖𝗬 𝗢𝗡𝗟𝗬)'),
      comment('202', ago(HOUR_MS), 'need a pool builder, Agency&nbsp;Only'),
      comment('203', ago(HOUR_MS), 'need a pool builder'),
      story('204', ago(HOUR_MS), 'Need a pool builder', { story_text: 'Open for agencies' }),
      comment('205', ago(HOUR_MS), 'We need a pool builder', { story_title: 'Ask HN: Work for agencies?' })
    ]);
    answer([story('500', new Date('2026-12-01T16:01:59Z'), DECEMBER, { num_comments: 20 })]);
    answer([]);
    const outcome = await searchHackerNews(contextOf(), query({ exclusions: ['agency only', 'for agencies'] }));
    expect(outcome.finds.map(find => find.url)).toEqual(['https://news.ycombinator.com/item?id=203', 'https://news.ycombinator.com/item?id=205']);
  });

  it('fails, logged, when a call is refused or its answer does not fit', async () => {
    standIn.answer(PATH, { status: 503, body: 'busy' });
    const logs = captureLogs();
    await expect(searchHackerNews(contextOf(logs), query())).rejects.toThrow(/^Hacker News answered 503$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Free source search stopped', source: 'hackernews', call: 'search' });
    answer([]);
    standIn.answer(PATH, { body: { hits: 'none', nbHits: 0 } });
    const second = captureLogs();
    await expect(searchHackerNews(contextOf(second), query())).rejects.toThrow(/^Hacker News answered with a body that does not fit/);
    expect(second.lines().at(-1)).toMatchObject({ level: 40, msg: 'Free source search stopped', call: 'threads' });
    answer([]);
    answer([story('500', new Date('2026-12-01T16:01:59Z'), DECEMBER, { num_comments: 20 })]);
    standIn.answer(PATH, { body: { hits: [], nbHits: -1 } });
    const third = captureLogs();
    await expect(searchHackerNews(contextOf(third), query())).rejects.toThrow(/^Hacker News answered with a body that does not fit/);
    expect(third.lines().at(-1)).toMatchObject({ level: 40, msg: 'Free source search stopped', call: 'thread' });
  });

  it('refuses, logged and with no call, a query that is not valid or a span after now', async () => {
    for (const [overrides, reason] of [
      [{ text: '!!!' }, /must hold a word/],
      [{ text: '' }, /text/],
      [{ exclusions: ['  '] as string[] }, /exclusions/],
      [{ since: ago(HOUR_MS), until: ago(2 * HOUR_MS) }, /must end after it starts/],
      [{ since: new Date(now.getTime() + 1) }, /it starts after now/],
      [{ until: new Date(now.getTime() + 1) }, /it ends after now/]
    ] as const) {
      const before = standIn.received().length;
      const logs = captureLogs();
      await expect(searchHackerNews(contextOf(logs), query(overrides))).rejects.toThrow(new RegExp(`^hackernews search refused: .*${reason.source}`, 's'));
      expect(standIn.received()).toHaveLength(before);
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Free source search refused', source: 'hackernews', reason: expect.stringMatching(reason) });
    }
  });
});

describe('threadTitle', () => {
  it('names the month in English, in UTC', () => {
    expect(threadTitle(new Date('2026-12-01T00:00:00Z'))).toBe(DECEMBER);
    expect(threadTitle(new Date('2027-01-31T23:59:59Z'))).toBe('Ask HN: Freelancer? Seeking freelancer? (January 2027)');
  });
});

describe('monthsOf', () => {
  it('gives the start of every month the span touches', () => {
    expect(monthsOf(new Date('2026-11-30T12:00:00Z'), new Date('2027-01-01T00:00:00Z'))).toEqual([new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z')]);
    expect(monthsOf(new Date('2026-12-05T00:00:00Z'), new Date('2026-12-06T00:00:00Z'))).toEqual([new Date('2026-12-01T00:00:00Z')]);
  });

  it('starts in the month of the start, ends in the month of the end and skips none', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 800 * DAY_MS }), fc.integer({ min: 0, max: 400 * DAY_MS }), (back, length) => {
        const since = ago(back);
        const until = new Date(since.getTime() + length);
        const months = monthsOf(since, until);
        expect(months[0]).toEqual(new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth())));
        expect(months.at(-1)).toEqual(new Date(Date.UTC(until.getUTCFullYear(), until.getUTCMonth())));
        for (const [index, month] of months.entries()) {
          expect(month.getUTCDate()).toBe(1);
          if (index > 0) expect((month.getUTCFullYear() - months[index - 1]!.getUTCFullYear()) * 12 + month.getUTCMonth() - months[index - 1]!.getUTCMonth()).toBe(1);
        }
      })
    );
  });
});
