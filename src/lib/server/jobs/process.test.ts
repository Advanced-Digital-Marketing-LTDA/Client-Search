import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, inject, it } from 'vitest';
import { appConnection } from '../testing/database.js';
import { uniqueKind } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { HEARTBEAT_STALE_MS } from './heartbeat.js';
import { newWorkerId, runWorkerProcess, workerHealthServer } from './process.js';
import { enqueueJob } from './queue.js';

const observer = appConnection();
afterAll(() => observer.pool.end());

const NOW = new Date('2033-03-03T03:03:03.000Z');
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(lastHeartbeat: Date | undefined) {
  const logs = captureLogs('worker');
  const server = workerHealthServer(logs.logger, () => lastHeartbeat, () => NOW);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  close = () => new Promise(resolve => server.close(() => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { logs, get: (path: string, init?: RequestInit) => fetch(new URL(path, base), init) };
}

describe('workerHealthServer', () => {
  it('answers ok, uncached, while the last heartbeat is recent enough', async () => {
    for (const last of [NOW, new Date(NOW.getTime() - HEARTBEAT_STALE_MS)]) {
      const { get, logs } = await serve(last);
      const response = await get('/healthz');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('ok\n');
      expect(logs.lines()).toEqual([]);
      await close?.();
      close = undefined;
    }
  });

  it('answers 503 and logs it when the heartbeat is stale or never happened', async () => {
    for (const last of [new Date(NOW.getTime() - HEARTBEAT_STALE_MS - 1), undefined]) {
      const { get, logs } = await serve(last);
      const response = await get('/healthz');
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('heartbeat stale\n');
      expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Worker health check failed: no recent heartbeat', ...(last && { lastHeartbeat: last.toISOString() }) }]);
      await close?.();
      close = undefined;
    }
  });

  it('answers 404 to anything but GET /healthz', async () => {
    const { get } = await serve(NOW);
    for (const [path, method] of [
      ['/', 'GET'],
      ['/healthz/', 'GET'],
      ['/healthz?full', 'GET'],
      ['/healthz', 'POST']
    ] as const) {
      const response = await get(path, { method });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('not found\n');
    }
  });
});

describe('newWorkerId', () => {
  it('names the host and process and differs every time', () => {
    const ids = new Set(Array.from({ length: 50 }, newWorkerId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(new RegExp(`^[^:]+:${process.pid}:[0-9a-f-]{36}$`));
  });
});

describe('runWorkerProcess', () => {
  it('answers its health check, runs jobs on its own connection, and closes both once stopped', async () => {
    const kind = uniqueKind();
    const base = Date.parse('2024-06-01T00:00:00.000Z');
    const started = Date.now();
    const clock = () => new Date(base + (Date.now() - started));
    await enqueueJob(observer.db, captureLogs().logger, { kind, payload: { n: 1 }, runAt: new Date(base - 1_000) });
    const logs = captureLogs('worker');
    const stop = new AbortController();
    let ran!: (payload: unknown) => void;
    const running = new Promise(resolve => (ran = resolve));
    const worker = runWorkerProcess({ DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 }, logs.logger, stop.signal, {
      handlers: () => ({ [kind]: async payload => ran(payload) }),
      schedules: []
    }, clock);
    expect(await running).toEqual({ n: 1 });
    const listening = logs.lines().find(line => line.msg === 'Worker health check listening') as { level: number; address: AddressInfo };
    expect(listening).toMatchObject({ level: 30, address: { address: '127.0.0.1' } });
    const url = `http://127.0.0.1:${listening.address.port}/healthz`;
    const health = await fetch(url);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok\n');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Database connection opened', applicationName: 'clientsearch-worker' }));
    stop.abort();
    await worker;
    await expect(fetch(url)).rejects.toThrow();
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Worker stopped' });
  });
});
