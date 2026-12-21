import type { RequestEvent } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { connectWebDatabase, webDatabase } from '#lib/server/db/web.js';
import { workerHeartbeats } from '#lib/server/db/schema.js';
import { recordHeartbeat } from '#lib/server/jobs/heartbeat.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { localsFor, requestEvent } from '#lib/server/testing/request-event.js';
import { GET } from './+server.js';

async function get() {
  const capture = captureLogs();
  const event = requestEvent(new Request('https://a.example/healthz/worker'), '/healthz/worker', localsFor(capture.logger)) as RequestEvent<Record<string, never>, '/healthz/worker'>;
  const response = await GET(event);
  return { response, lines: capture.lines() };
}

const LIVE_WORKER = `healthz-worker-${crypto.randomUUID()}`;

afterAll(async () => {
  if (!webDatabase().pool.ended) await webDatabase().pool.end();
});

describe('GET /healthz/worker', () => {
  it('fails loudly, rather than reporting a database outage, when startup never connected the database', async () => {
    await expect(get()).rejects.toThrow('The web database was used before the server connected it');
  });

  it('answers ok as uncached plain text when a worker recorded a heartbeat lately', async () => {
    await connectWebDatabase(inject('databaseUrl'), captureLogs().logger);
    await recordHeartbeat(webDatabase().db, captureLogs().logger, { workerId: LIVE_WORKER, startedAt: new Date() }, new Date());
    const { response, lines } = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('ok\n');
    expect(lines).toEqual([]);
  });

  it('answers 503 without caching and logs why when no worker has recorded a heartbeat lately', async () => {
    // Only this file records heartbeats near the present; the job tests date theirs in the past.
    const { db } = webDatabase();
    await db.delete(workerHeartbeats).where(eq(workerHeartbeats.workerId, LIVE_WORKER));
    await recordHeartbeat(db, captureLogs().logger, { workerId: `healthz-worker-${crypto.randomUUID()}`, startedAt: new Date(0) }, new Date(Date.now() - 61_000));
    const { response, lines } = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('worker unavailable\n');
    expect(lines).toMatchObject([{ level: 50, msg: 'Worker health check failed: no worker is running', problem: expect.stringMatching(/^no worker heartbeat for 6\d seconds$/) }]);
  });

  it('answers 503 without caching and logs the failure when the database does not answer', async () => {
    await webDatabase().pool.end();
    const { response, lines } = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('database unavailable\n');
    expect(lines[0]).toMatchObject({ level: 50, msg: 'Worker health check failed: database did not answer', err: { message: expect.stringContaining('worker_heartbeats'), cause: { message: 'Cannot use a pool after calling end on the pool' } } });
  });
});
