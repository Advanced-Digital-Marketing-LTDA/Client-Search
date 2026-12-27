import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, inject, it } from 'vitest';
import { appConnection } from '../testing/database.js';
import { uniqueKind } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { HEARTBEAT_STALE_MS } from './heartbeat.js';
import { newWorkerId, runWorkerProcess, workerHealthServer, type WorkerWork } from './process.js';
import { enqueueJob } from './queue.js';

const observer = appConnection();
afterAll(() => observer.pool.end());

const NOW = new Date('2033-03-03T03:03:03.000Z');
/** For workers that record heartbeats: only the health route's tests record them near the present. */
const PAST = new Date('2003-03-03T03:03:03.000Z');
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
      schedules: [],
      listeners: []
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

  it('prepares before any job or listener starts, and starts none when that fails', async () => {
    const env = { DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 };
    const steps: string[] = [];
    const work = (prepare: WorkerWork['prepare']): WorkerWork => ({
      prepare,
      handlers: () => {
        steps.push('jobs');
        return {};
      },
      schedules: [],
      listeners: [
        async (_db, signal) => {
          steps.push('listener');
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
      ]
    });
    const stop = new AbortController();
    const prepared = work(async db => {
      steps.push(`prepared ${(await db.execute<{ one: number }>(sql`select 1 as one`)).rows[0]!.one}`);
    });
    const worker = runWorkerProcess(env, captureLogs('worker').logger, stop.signal, prepared, () => PAST);
    await expect.poll(() => steps).toEqual(['prepared 1', 'jobs', 'listener']);
    stop.abort();
    await worker;
    const refused = work(() => Promise.reject(new Error('not prepared')));
    await expect(runWorkerProcess(env, captureLogs('worker').logger, new AbortController().signal, refused, () => PAST)).rejects.toThrow('not prepared');
    expect(steps).toHaveLength(3);
  });

  it('runs its listeners beside the jobs until stopped, and stops everything and fails when one fails', async () => {
    const env = { DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 };
    const logs = captureLogs('worker');
    const stop = new AbortController();
    const heard: string[] = [];
    const listener = async (db: Parameters<WorkerWork['listeners'][number]>[0], signal: AbortSignal) => {
      heard.push(String((await db.execute<{ one: number }>(sql`select 1 as one`)).rows[0]!.one));
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      heard.push('stopped');
    };
    const worker = runWorkerProcess(env, logs.logger, stop.signal, { handlers: () => ({}), schedules: [], listeners: [listener] }, () => PAST);
    await expect.poll(() => heard).toEqual(['1']);
    stop.abort();
    await worker;
    expect(heard).toEqual(['1', 'stopped']);

    const failing = captureLogs('worker');
    const broken = new Error('stream gone');
    let loopStopped = false;
    const failed = runWorkerProcess(
      env,
      failing.logger,
      new AbortController().signal,
      {
        handlers: () => ({}),
        schedules: [],
        listeners: [
          async () => {
            throw broken;
          },
          async (_db, signal) => {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            loopStopped = true;
          }
        ]
      },
      () => PAST
    );
    await expect(failed).rejects.toBe(broken);
    expect(loopStopped).toBe(true);
    expect(failing.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Worker stopping: part of it failed', part: 'listener 1', err: expect.objectContaining({ message: 'stream gone' }) }));
    expect(failing.lines().at(-1)).toMatchObject({ msg: 'Worker stopped' });
  });

  it('keeps what its jobs lean on until the last job is done', async () => {
    const env = { DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 };
    const logs = captureLogs('worker');
    const stop = new AbortController();
    const steps: string[] = [];
    const until = (step: string) => async (_db: unknown, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      steps.push(step);
    };
    const kind = uniqueKind();
    await enqueueJob(observer.db, logs.logger, { kind, payload: {}, runAt: new Date(0) });
    const slow = async () => {
      stop.abort();
      await expect.poll(() => steps).toContain('listener over');
      steps.push('job done');
    };
    await runWorkerProcess(env, logs.logger, stop.signal, { handlers: () => ({ [kind]: slow }), schedules: [], listeners: [until('listener over')], props: [until('prop over')] }, () => new Date());
    expect(steps).toEqual(['listener over', 'job done', 'prop over']);
  });

  it('fails when a listener ends before the worker is stopped, and when its job loop fails, naming the part', async () => {
    const env = { DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 };
    const ended = captureLogs('worker');
    let stopped = false;
    const untilStopped = async (_db: unknown, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      stopped = true;
    };
    const early = runWorkerProcess(env, ended.logger, new AbortController().signal, { handlers: () => ({}), schedules: [], listeners: [untilStopped, async () => {}] }, () => PAST);
    await expect(early).rejects.toThrow('Listener 2 ended before the worker was stopped');
    expect(stopped).toBe(true);
    expect(ended.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Worker stopping: part of it failed', part: 'listener 2' }));

    const loopFailed = captureLogs('worker');
    stopped = false;
    const broken = new Error('handlers gone');
    const failed = runWorkerProcess(
      env,
      loopFailed.logger,
      new AbortController().signal,
      {
        handlers: () => {
          throw broken;
        },
        schedules: [],
        listeners: [untilStopped]
      },
      () => PAST
    );
    await expect(failed).rejects.toBe(broken);
    expect(stopped).toBe(true);
    expect(loopFailed.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Worker stopping: part of it failed', part: 'job loop', err: expect.objectContaining({ message: 'handlers gone' }) }));
  });

  it('logs each part that fails by name, and fails with all of them', async () => {
    const logs = captureLogs('worker');
    const [first, second] = [new Error('stream gone'), new Error('place not saved')];
    const failed = runWorkerProcess(
      { DATABASE_URL: inject('databaseUrl'), HOST: '127.0.0.1', PORT: 0 },
      logs.logger,
      new AbortController().signal,
      {
        handlers: () => ({}),
        schedules: [],
        listeners: [
          async () => {
            throw first;
          },
          async (_db, signal) => {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            throw second;
          }
        ]
      },
      () => PAST
    );
    await expect(failed).rejects.toMatchObject({ message: '2 parts of the worker failed', errors: [first, second] });
    expect(logs.lines().filter(line => 'part' in line)).toEqual([
      expect.objectContaining({ level: 50, msg: 'Worker stopping: part of it failed', part: 'listener 1', err: expect.objectContaining({ message: 'stream gone' }) }),
      expect.objectContaining({ level: 50, msg: 'Worker part failed while stopping', part: 'listener 2', err: expect.objectContaining({ message: 'place not saved' }) })
    ]);
  });
});
