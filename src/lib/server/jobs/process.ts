import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { hostname } from 'node:os';
import type { Logger } from 'pino';
import { closingAfter, connect, type Database } from '../db/client.js';
import { HEALTH_HEADERS } from '../health.js';
import { HEARTBEAT_STALE_MS } from './heartbeat.js';
import type { Schedule } from './schedules.js';
import { runWorker, type JobHandler } from './worker.js';

/** A name for this worker process that no other process shares, readable in the logs and the jobs table. */
export function newWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID()}`;
}

/**
 * The worker's own health check, for the container's: GET /healthz answers ok while the worker has recorded a
 * heartbeat recently, and 503 once it has not. The image's health check calls the same path on the web server.
 */
export function workerHealthServer(logger: Logger, lastHeartbeat: () => Date | undefined, clock: () => Date): Server {
  return createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/healthz') {
      response.writeHead(404, HEALTH_HEADERS).end('not found\n');
      return;
    }
    const last = lastHeartbeat();
    if (last && clock().getTime() - last.getTime() <= HEARTBEAT_STALE_MS) {
      response.writeHead(200, HEALTH_HEADERS).end('ok\n');
      return;
    }
    logger.error({ lastHeartbeat: last }, 'Worker health check failed: no recent heartbeat');
    response.writeHead(503, HEALTH_HEADERS).end('heartbeat stale\n');
  });
}

type Listener = (db: Database, signal: AbortSignal) => Promise<void>;

/**
 * The work a worker process does: what it does first, its job handlers, made for its database connection, its own schedules, and the
 * listeners that run beside the jobs until the worker stops, such as one reading a live stream.
 */
export interface WorkerWork {
  /** Done once, before any job or listener starts. */
  prepare?: (db: Database) => Promise<void>;
  handlers: (db: Database) => Readonly<Record<string, JobHandler>>;
  schedules: readonly Schedule[];
  listeners: readonly Listener[];
  /** Those the jobs lean on, which run until the last job is done. */
  props?: readonly Listener[];
}

export interface WorkerProcessEnv {
  DATABASE_URL: string;
  HOST: string;
  PORT: number;
}

/** Throws what the parts of the worker failed with: the one failure as it is, or all of them together. */
function throwFailures(settled: readonly PromiseSettledResult<void>[]): void {
  const failures = settled.flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : []));
  const [only] = failures;
  if (failures.length === 1) throw only;
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} parts of the worker failed`);
}

/**
 * The worker command: answers its health check, runs jobs and listeners as the app role until `stop` aborts, then
 * closes everything. When the job loop or a listener fails, the rest are stopped and the process fails with it.
 */
export async function runWorkerProcess(env: WorkerProcessEnv, logger: Logger, stop: AbortSignal, work: WorkerWork, clock: () => Date): Promise<void> {
  let lastHeartbeat: Date | undefined;
  const health = workerHealthServer(logger, () => lastHeartbeat, clock);
  health.listen(env.PORT, env.HOST);
  await once(health, 'listening');
  logger.info({ address: health.address() }, 'Worker health check listening');
  const closeHealth = () => new Promise<void>((resolve, reject) => health.close(err => (err ? reject(err) : resolve())));
  const props = work.props ?? [];
  // The job loop, its heartbeat and each listener can each hold a connection at once.
  const { pool, db } = connect(env.DATABASE_URL, logger, { applicationName: 'clientsearch-worker', max: 2 + work.listeners.length + props.length });
  const halt = new AbortController();
  const signal = AbortSignal.any([stop, halt.signal]);
  const jobsDone = new AbortController();
  const halting = (part: string, task: () => Promise<void>) =>
    (async () => {
      await task();
      if (!signal.aborted) throw new Error(`${part[0]!.toUpperCase()}${part.slice(1)} ended before the worker was stopped`);
    })().catch((err: unknown) => {
      logger.error({ err, part }, signal.aborted ? 'Worker part failed while stopping' : 'Worker stopping: part of it failed');
      halt.abort();
      throw err;
    });
  const everything = async () => {
    await work.prepare?.(db);
    const settled = await Promise.allSettled([
      halting('job loop', () => runWorker({ db, logger, workerId: newWorkerId(), handlers: work.handlers(db), schedules: work.schedules, stop: signal, clock, onHeartbeat: at => (lastHeartbeat = at) })).finally(() => jobsDone.abort()),
      ...props.map((hold, index) => halting(`prop ${index + 1}`, () => hold(db, jobsDone.signal))),
      ...work.listeners.map((listen, index) => halting(`listener ${index + 1}`, () => listen(db, signal)))
    ]);
    throwFailures(settled);
  };
  await closingAfter(
    env.DATABASE_URL,
    logger,
    everything,
    async () => {
      await closeHealth();
      await pool.end();
    }
  );
}
