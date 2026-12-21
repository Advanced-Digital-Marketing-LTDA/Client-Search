import type { RequestEvent } from '@sveltejs/kit';
import { afterAll, describe, expect, inject, it, vi } from 'vitest';
import { connectWebDatabase, webDatabase } from '#lib/server/db/web.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { localsFor, requestEvent } from '#lib/server/testing/request-event.js';
import { GET } from './+server.js';

async function get() {
  const capture = captureLogs();
  const event = requestEvent(new Request('https://a.example/healthz'), '/healthz', localsFor(capture.logger)) as RequestEvent<Record<string, never>, '/healthz'>;
  const response = await GET(event);
  return { response, lines: capture.lines() };
}

afterAll(async () => {
  if (!webDatabase().pool.ended) await webDatabase().pool.end();
});

describe('GET /healthz', () => {
  it('fails loudly, rather than reporting a database outage, when startup never connected the database', async () => {
    await expect(get()).rejects.toThrow('The web database was used before the server connected it');
  });

  it('answers ok as uncached plain text when the database answers, whether or not a worker is running', async () => {
    await connectWebDatabase(inject('databaseUrl'), captureLogs().logger);
    // A web server must pass its own health check before its first worker is deployed, and while a worker is down.
    // Far enough ahead that every heartbeat in the database is stale.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('3999-01-01T00:00:00.000Z'));
    const { response, lines } = await get().finally(() => vi.useRealTimers());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('ok\n');
    expect(lines).toEqual([]);
  });

  it('answers 503 without caching and logs the failure when the database does not answer', async () => {
    await webDatabase().pool.end();
    const { response, lines } = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('database unavailable\n');
    expect(lines[0]).toMatchObject({ level: 50, msg: 'Health check failed: database did not answer', err: { message: expect.stringContaining('pool') } });
  });
});
