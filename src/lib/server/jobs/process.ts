import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { hostname } from 'node:os';
import type { Logger } from 'pino';
import { closingAfter, connect, type Database } from '../db/client.js';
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
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
  return createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/healthz') {
      response.writeHead(404, headers).end('not found\n');
      return;
    }
    const last = lastHeartbeat();
    if (last && clock().getTime() - last.getTime() <= HEARTBEAT_STALE_MS) {
      response.writeHead(200, headers).end('ok\n');
      return;
    }
    logger.error({ lastHeartbeat: last }, 'Worker health check failed: no recent heartbeat');
    response.writeHead(503, headers).end('heartbeat stale\n');
  });
}

/** The jobs a worker process runs: its handlers, made for its database connection, and its own schedules. */
export interface WorkerWork {
  handlers: (db: Database) => Readonly<Record<string, JobHandler>>;
  schedules: readonly Schedule[];
}

export interface WorkerProcessEnv {
  DATABASE_URL: string;
  HOST: string;
  PORT: number;
}

/** The worker command: answers its health check, runs jobs as the app role until `stop` aborts, then closes everything. */
export async function runWorkerProcess(env: WorkerProcessEnv, logger: Logger, stop: AbortSignal, work: WorkerWork, clock: () => Date): Promise<void> {
  let lastHeartbeat: Date | undefined;
  const health = workerHealthServer(logger, () => lastHeartbeat, clock);
  health.listen(env.PORT, env.HOST);
  await once(health, 'listening');
  logger.info({ address: health.address() }, 'Worker health check listening');
  const closeHealth = () => new Promise<void>((resolve, reject) => health.close(err => (err ? reject(err) : resolve())));
  const { pool, db } = connect(env.DATABASE_URL, logger, { applicationName: 'clientsearch-worker', max: 2 });
  await closingAfter(
    env.DATABASE_URL,
    logger,
    () =>
      runWorker({ db, logger, workerId: newWorkerId(), handlers: work.handlers(db), schedules: work.schedules, stop, clock, onHeartbeat: at => (lastHeartbeat = at) }),
    async () => {
      await closeHealth();
      await pool.end();
    }
  );
}
