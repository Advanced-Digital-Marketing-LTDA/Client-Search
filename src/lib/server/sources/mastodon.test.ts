import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOUR_MS } from '../search/window.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { searchMastodon } from './mastodon.js';
import type { SourceContext, SourceQuery } from './source.js';

const now = new Date('2026-12-21T15:30:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const PATH = '/api/v1/timelines/tag/hiring';

let first: SearchStandIn;
let second: SearchStandIn;
beforeAll(async () => {
  [first, second] = await Promise.all([startSearchStandIn(), startSearchStandIn()]);
});
afterAll(() => Promise.all([first.close(), second.close()]));

const contextOf = (logs: CapturedLogs = captureLogs(), instances = [first.origin, second.origin], signal = new AbortController().signal): SourceContext => ({
  logger: logs.logger,
  endpoints: { hackernews: 'http://127.0.0.1:1/', mastodon: instances, jetstream: 'ws://127.0.0.1:1/' },
  signal,
  timeoutMs: 2_000,
  now
});
const query = (overrides: Partial<SourceQuery> = {}): SourceQuery => ({ text: 'need a pool builder', language: 'en', exclusions: [], since: ago(6 * HOUR_MS), until: null, ...overrides });
const status = (id: string, at: Date, content: string, extra: object = {}) => ({
  id,
  uri: `https://origin.test/users/a/statuses/${id}`,
  url: `https://origin.test/@a/${id}`,
  created_at: at.toISOString(),
  content,
  spoiler_text: '',
  visibility: 'public',
  account: { id: '1', acct: 'a@origin.test' },
  reblog: null,
  ...extra
});
const page = (standIn: SearchStandIn, statuses: unknown[]) => standIn.answer(PATH, { body: statuses });
const sent = (standIn: SearchStandIn, from: number) => standIn.received().slice(from).map(request => request.query.toString());

describe('searchMastodon', () => {
  it('reads each instance’s hiring hashtags and keeps each post holding every word of the phrase once', async () => {
    const [fromFirst, fromSecond] = [first.received().length, second.received().length];
    const shared = status('10', ago(HOUR_MS), '<p>We <span>need</span> a pool builder in Austin. <a href="https://x.test/tags/hiring">#hiring</a></p>');
    page(first, [
      shared,
      status('11', ago(2 * HOUR_MS), '<p>Hiring a web developer</p>'),
      status('12', ago(2 * HOUR_MS), '<p>Need a pool builder? Agency only</p>'),
      status('13', ago(2 * HOUR_MS), '<p>Builder for a pool, need quotes</p>', { spoiler_text: 'Job', url: null }),
      { id: '14', content: 'no date' },
      status('15', ago(3 * HOUR_MS), 'Need a', { spoiler_text: 'Pool builder' }),
      status('16', ago(7 * HOUR_MS), 'older than the span: need a pool builder')
    ]);
    page(second, [{ ...shared, id: '9000', url: 'https://second.test/@a@origin.test/9000' }]);
    page(second, []);
    const logs = captureLogs();
    const outcome = await searchMastodon(contextOf(logs), query({ exclusions: ['agency only'] }));
    expect(outcome).toEqual({
      finds: [
        { url: 'https://origin.test/@a/10', title: null, snippet: 'We need a pool builder in Austin. #hiring', published: { at: ago(HOUR_MS), precision: 'time' }, source: 'mastodon' },
        { url: 'https://origin.test/@a/15', title: null, snippet: 'Pool builder\nNeed a', published: { at: ago(3 * HOUR_MS), precision: 'time' }, source: 'mastodon' }
      ],
      failures: []
    });
    expect(sent(first, fromFirst)).toEqual(['limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired']);
    expect(sent(second, fromSecond)).toEqual(['limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired', 'limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired&max_id=9000']);
    expect(first.received().at(-1)).toMatchObject({ method: 'GET', path: PATH, headers: { accept: 'application/json' } });
    expect(logs.lines()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: 40, msg: 'Free source results left out', source: 'mastodon', skipped: 2 }),
        expect.objectContaining({ level: 20, msg: 'Free source search finished', source: 'mastodon', finds: 2, failed: 0, read: 6, skipped: 2, unmatched: 1, leftOut: 1 })
      ])
    );
  });

  it('reads older pages until one reaches back past the span, and keeps only posts inside it', async () => {
    const before = first.received().length;
    page(first, [status('30', ago(HOUR_MS), 'need a pool builder, newer than the span')]);
    page(first, [status('29', ago(2 * HOUR_MS), 'need a pool builder, at the end of the span'), status('28', ago(4 * HOUR_MS), 'need a pool builder, in it')]);
    page(first, [status('27', ago(5 * HOUR_MS), 'need a pool builder, and this'), status('25', ago(6 * HOUR_MS), 'need a pool builder, at its start')]);
    page(first, [status('24', ago(6 * HOUR_MS), 'need a pool builder, also at its start'), status('23', ago(9 * HOUR_MS), 'need a pool builder, before it')]);
    const logs = captureLogs();
    const outcome = await searchMastodon(contextOf(logs, [first.origin]), query({ since: ago(6 * HOUR_MS), until: ago(2 * HOUR_MS) }));
    expect(outcome.finds.map(find => find.url)).toEqual(['https://origin.test/@a/29', 'https://origin.test/@a/28', 'https://origin.test/@a/27', 'https://origin.test/@a/25', 'https://origin.test/@a/24']);
    expect(sent(first, before)).toEqual([
      'limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired',
      'limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired&max_id=30',
      'limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired&max_id=28',
      'limit=40&any%5B%5D=freelance&any%5B%5D=getfedihired&max_id=25'
    ]);
    expect(logs.lines().filter(line => line.level === 40)).toEqual([]);
  });

  it('stops at an empty page, and logs an instance cut short after five pages', async () => {
    page(first, []);
    expect((await searchMastodon(contextOf(captureLogs(), [first.origin]), query())).finds).toEqual([]);
    const before = first.received().length;
    for (let n = 0; n < 6; n += 1) page(first, [status(String(60 - n), ago((n + 1) * 10 * 60_000), 'need a pool builder')]);
    const logs = captureLogs();
    const outcome = await searchMastodon(contextOf(logs, [first.origin]), query());
    expect(outcome.finds).toHaveLength(5);
    expect(outcome.failures).toEqual([{ at: first.origin, error: new Error(`Mastodon instance ${first.origin} has more posts in the span than 5 pages hold`) }]);
    expect(first.received()).toHaveLength(before + 5);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Free source results cut short', source: 'mastodon', instance: first.origin, pages: 5 }));
    page(first, []);
    await searchMastodon(contextOf(captureLogs(), [first.origin]), query());
  });

  it('goes on past an instance that fails, and names it in the outcome', async () => {
    first.answer(PATH, { status: 422, body: { error: 'This method requires an authenticated user' } });
    page(second, [status('70', ago(HOUR_MS), 'need a pool builder')]);
    page(second, []);
    const logs = captureLogs();
    const outcome = await searchMastodon(contextOf(logs), query());
    expect(outcome.finds.map(find => find.url)).toEqual(['https://origin.test/@a/70']);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toMatchObject({ at: first.origin, error: { message: `Mastodon instance ${first.origin} failed`, cause: { message: `Mastodon (${new URL(first.origin).host}) answered 422` } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Mastodon instance failed', source: 'mastodon', instance: first.origin }));
  });

  it('keeps the posts an instance sent before a later page failed', async () => {
    page(first, [status('80', ago(HOUR_MS), 'need a pool builder')]);
    first.answer(PATH, { status: 503, body: 'busy' });
    page(second, []);
    const outcome = await searchMastodon(contextOf(), query());
    expect(outcome.finds.map(find => find.url)).toEqual(['https://origin.test/@a/80']);
    expect(outcome.failures).toMatchObject([{ at: first.origin, error: { message: `Mastodon instance ${first.origin} failed` } }]);
  });

  it('fails, logged, when every instance fails', async () => {
    first.answer(PATH, { status: 401, body: { error: 'The access token is invalid' } });
    second.answer(PATH, { body: { error: 'not a list' } });
    const logs = captureLogs();
    const failed = searchMastodon(contextOf(logs), query());
    await expect(failed).rejects.toBeInstanceOf(AggregateError);
    await expect(failed).rejects.toMatchObject({
      message: 'Every Mastodon instance failed',
      errors: [
        { message: `Mastodon instance ${first.origin} failed`, cause: { message: `Mastodon (${new URL(first.origin).host}) answered 401` } },
        { message: `Mastodon instance ${second.origin} failed`, cause: { message: expect.stringMatching(/^Mastodon answered with a body that does not fit/) } }
      ]
    });
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Every Mastodon instance failed', source: 'mastodon', instances: [first.origin, second.origin] });
  });

  it('fails an instance whose page holds no post it can read, and goes on', async () => {
    page(first, [{ id: '1' }, { id: '2', url: 'ftp://x.test/' }]);
    page(second, [status('80', ago(HOUR_MS), '𝗡𝗲𝗲𝗱 𝗮 𝗽𝗼𝗼𝗹 𝗯𝘂𝗶𝗹𝗱𝗲𝗿, 𝗮𝗴𝗲𝗻𝗰𝘆 𝗼𝗻𝗹𝘆'), status('81', ago(HOUR_MS), '𝗡𝗲𝗲𝗱 𝗮 𝗽𝗼𝗼𝗹 𝗯𝘂𝗶𝗹𝗱𝗲𝗿')]);
    page(second, []);
    const outcome = await searchMastodon(contextOf(), query({ exclusions: ['agency only'] }));
    expect(outcome.finds.map(find => find.url)).toEqual(['https://origin.test/@a/81']);
    expect(outcome.failures).toEqual([{ at: first.origin, error: expect.objectContaining({ cause: expect.objectContaining({ message: 'Mastodon sent a page of 2 posts with none that could be read' }) }) }]);
  });

  it('stops at once, with no instance logged as failed, when the search is called off', async () => {
    first.answer(PATH, { delayMs: 500, body: [] });
    page(second, []);
    const stop = new AbortController();
    const logs = captureLogs();
    const search = searchMastodon(contextOf(logs, [first.origin, second.origin], stop.signal), query());
    setTimeout(() => stop.abort(), 30);
    await expect(search).rejects.toThrow(`Mastodon (${new URL(first.origin).host}) could not be reached`);
    expect(logs.lines().some(line => line.msg === 'Mastodon instance failed' || line.msg === 'Every Mastodon instance failed')).toBe(false);
  });

  it('fails, logged, with no instance to read', async () => {
    const logs = captureLogs();
    await expect(searchMastodon(contextOf(logs, []), query())).rejects.toThrow(/^No Mastodon instance is set$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'No Mastodon instance is set', source: 'mastodon' });
  });

  it('refuses, logged and with no call, a query that is not valid', async () => {
    const before = first.received().length;
    const logs = captureLogs();
    await expect(searchMastodon(contextOf(logs), query({ text: '?!' }))).rejects.toThrow(/^mastodon search refused: .*must hold a word/s);
    expect(first.received()).toHaveLength(before);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Free source search refused', source: 'mastodon' });
  });
});
