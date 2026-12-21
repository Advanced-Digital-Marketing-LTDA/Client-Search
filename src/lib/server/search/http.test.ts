import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { postJson } from './adapter.js';
import { callProvider, resolveRedirect } from './http.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const options = (signal = new AbortSignal(), timeoutMs = 2_000) => ({ name: 'Tavily', signal, timeoutMs });
const never = () => new AbortController().signal;
const request = (path: string) => postJson(`${standIn.origin}${path}`, { authorization: 'Bearer test' }, { query: 'q' });

describe('callProvider', () => {
  it('sends the request and returns the JSON body', async () => {
    standIn.answer('/ok', { body: { results: [1] } });
    const logs = captureLogs();
    expect(await callProvider(logs.logger, request('/ok'), options(never()))).toEqual({ results: [1] });
    expect(standIn.received().at(-1)).toMatchObject({ method: 'POST', path: '/ok', body: '{"query":"q"}', headers: { authorization: 'Bearer test', 'content-type': 'application/json' } });
    expect(logs.lines()).toMatchObject([
      { level: 20, msg: 'Search call sent', provider: 'Tavily', endpoint: `${standIn.origin}/ok` },
      { level: 20, msg: 'Search call answered', provider: 'Tavily', status: 200 }
    ]);
  });

  it('fails with the status and body when the provider refuses, and logs them', async () => {
    standIn.answer('/refused', { status: 432, body: { detail: { error: 'Plan limit reached' } } });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/refused'), options(never()))).rejects.toThrow(/^Tavily answered 432$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search call refused', status: 432, body: '{"detail":{"error":"Plan limit reached"}}' });
  });

  it('fails on a body that is not JSON, and logs it', async () => {
    standIn.answer('/html', { body: '<html>busy</html>' });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/html'), options(never()))).rejects.toMatchObject({ message: 'Tavily answered with a body that is not JSON', cause: expect.any(SyntaxError) });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search call answered with a body that is not JSON', body: '<html>busy</html>' });
  });

  it('gives up after its timeout, and when the caller calls the search off', async () => {
    standIn.answer('/slow', { delayMs: 1_000, body: {} });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/slow'), options(never(), 50))).rejects.toThrow('Tavily could not be reached');
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search call failed', err: { message: 'The operation was aborted due to timeout' } });
    standIn.answer('/slow', { delayMs: 1_000, body: {} });
    const caller = new AbortController();
    const call = callProvider(captureLogs().logger, request('/slow'), options(caller.signal, 5_000));
    setTimeout(() => caller.abort(), 20);
    await expect(call).rejects.toMatchObject({ message: 'Tavily could not be reached', cause: { name: 'AbortError' } });
  });
});

describe('callProvider and redirects', () => {
  it('never follows a redirect, so the key in its headers goes nowhere else', async () => {
    standIn.answer('/moved', { status: 302, headers: { location: `${standIn.origin}/elsewhere` }, body: '' });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/moved'), options(never()))).rejects.toThrow(/^Tavily answered 302$/);
    expect(standIn.received().some(received => received.path === '/elsewhere')).toBe(false);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search call refused', status: 302, location: `${standIn.origin}/elsewhere` });
  });

  it('fails, logged, when the body stops arriving', async () => {
    standIn.answer('/stalled', { body: { results: [] }, stallBody: true });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/stalled'), options(never(), 100))).rejects.toMatchObject({ message: 'Tavily’s answer could not be read', cause: expect.anything() });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search answer could not be read', provider: 'Tavily', status: 200 });
  });

  it('fails with the status when a refusal’s body stops arriving, and logs that it could not be read', async () => {
    standIn.answer('/stalled-refusal', { status: 432, body: { detail: 'Plan limit reached' }, stallBody: true });
    const logs = captureLogs();
    await expect(callProvider(logs.logger, request('/stalled-refusal'), options(never(), 100))).rejects.toThrow(/^Tavily answered 432$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search call refused', provider: 'Tavily', status: 432, body: null, err: { message: expect.any(String) } });
  });
});

describe('resolveRedirect', () => {
  const link = (path: string) => `${standIn.origin}${path}`;

  it('reads where a redirect on the provider’s origin points, without following it', async () => {
    standIn.answer('/r/1', { status: 302, headers: { location: 'https://www.reddit.com/r/a/' }, body: '' });
    const logs = captureLogs();
    expect(await resolveRedirect(logs.logger, link('/r/1'), standIn.origin, options(never()))).toBe('https://www.reddit.com/r/a/');
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Search result redirect read', provider: 'Tavily' }]);
    standIn.answer('/r/2', { status: 301, headers: { location: 'http://example.com/x' }, body: '' });
    expect(await resolveRedirect(logs.logger, link('/r/2'), standIn.origin, options(never()))).toBe('http://example.com/x');
    for (const status of [303, 307, 308]) {
      standIn.answer('/r/3', { status, headers: { location: 'https://example.com/y' }, body: '' });
      expect([status, await resolveRedirect(logs.logger, link('/r/3'), standIn.origin, options(never()))]).toEqual([status, 'https://example.com/y']);
    }
  });

  it('gives null, logged, for a link elsewhere, an answer that is not a redirect, or one to something other than a web page', async () => {
    const logs = captureLogs();
    const before = standIn.received().length;
    expect(await resolveRedirect(logs.logger, 'https://example.com/page', standIn.origin, options(never()))).toBeNull();
    expect(standIn.received()).toHaveLength(before);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search result link is not on the provider’s redirect', origin: 'https://example.com' });
    const answers = [
      { status: 200, headers: { location: 'https://example.com/' } },
      { status: 300, headers: { location: 'https://example.com/' } },
      { status: 304, headers: { location: 'https://example.com/' } },
      { status: 400, headers: { location: 'https://example.com/' } },
      { status: 302 },
      { status: 302, headers: { location: '/relative' } },
      { status: 302, headers: { location: 'javascript:alert(1)' } }
    ];
    for (const answer of answers) {
      standIn.answer('/r/bad', { ...answer, body: '' });
      expect([answer, await resolveRedirect(logs.logger, link('/r/bad'), standIn.origin, options(never()))]).toEqual([answer, null]);
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search result redirect does not point to a web page', status: answer.status });
    }
  });

  it('fails, logged, when the redirect is throttled, broken or does not answer, and when the caller calls the search off', async () => {
    for (const status of [429, 500, 503]) {
      standIn.answer('/r/busy', { status, body: '' });
      const logs = captureLogs();
      await expect(resolveRedirect(logs.logger, link('/r/busy'), standIn.origin, options(never()))).rejects.toThrow(`Tavily’s redirect answered ${status}`);
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search result redirect refused', status });
    }
    standIn.answer('/r/slow', { status: 302, headers: { location: 'https://example.com/' }, delayMs: 1_000, body: '' });
    const logs = captureLogs();
    await expect(resolveRedirect(logs.logger, link('/r/slow'), standIn.origin, options(never(), 50))).rejects.toMatchObject({ message: 'Tavily’s redirect could not be reached', cause: { name: 'TimeoutError' } });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search result redirect could not be read', err: { message: 'The operation was aborted due to timeout' } });
    standIn.answer('/r/slow', { status: 302, headers: { location: 'https://example.com/' }, delayMs: 1_000, body: '' });
    const caller = new AbortController();
    const resolving = resolveRedirect(captureLogs().logger, link('/r/slow'), standIn.origin, options(caller.signal, 5_000));
    setTimeout(() => caller.abort(), 20);
    await expect(resolving).rejects.toMatchObject({ message: 'Tavily’s redirect could not be reached', cause: { name: 'AbortError' } });
  });
});
