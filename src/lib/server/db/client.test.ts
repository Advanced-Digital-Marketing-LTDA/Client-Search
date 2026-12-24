import { randomBytes } from 'node:crypto';
import { connect as connectSocket, createServer, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { describe, expect, inject, it } from 'vitest';
import { urlFor } from '../testing/global-setup.js';
import { captureLogs } from '../testing/log-capture.js';
import { closingAfter, connect, withClient } from './client.js';
import { checkDatabase } from './health.js';

const quiet = captureLogs('setup').logger;

describe('connect', () => {
  it('names the connection, cancels slow statements after 15 seconds and logs each new connection', async () => {
    const capture = captureLogs();
    const { pool } = connect(inject('databaseUrl'), capture.logger, { applicationName: 'clientsearch-client-test' });
    try {
      const { rows } = await pool.query<{ name: string; timeout: string }>("select current_setting('application_name') as name, current_setting('statement_timeout') as timeout");
      expect(rows).toEqual([{ name: 'clientsearch-client-test', timeout: '15s' }]);
      expect(capture.lines()).toMatchObject([{ level: 20, msg: 'Database connection opened', applicationName: 'clientsearch-client-test' }]);
    } finally {
      await pool.end();
    }
  });

  it('holds at most the given number of connections', async () => {
    const { pool } = connect(inject('databaseUrl'), captureLogs().logger, { applicationName: 'clientsearch-client-test', max: 1 });
    try {
      expect(pool.options.max).toBe(1);
      await Promise.all([pool.query('select pg_sleep(0.05)'), pool.query('select pg_sleep(0.05)')]);
      expect(pool.totalCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('uses ten connections unless told otherwise', async () => {
    const { pool } = connect(inject('databaseUrl'), captureLogs().logger, { applicationName: 'clientsearch-client-test' });
    expect(pool.options.max).toBe(10);
    await pool.end();
  });

  it('logs a connection the server kills while it is in use at error, fails its work, and keeps working', async () => {
    const capture = captureLogs();
    const { db, pool } = connect(inject('databaseUrl'), capture.logger, { applicationName: 'clientsearch-client-test' });
    const failed = () => capture.lines().filter(line => line.msg === 'Database connection failed while in use');
    try {
      const work = db.transaction(async tx => {
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await withClient(inject('setupDatabaseUrl'), quiet, admin => admin.query('select pg_terminate_backend($1)', [rows[0]!.pid]));
        // Nothing runs on the connection when it dies.
        await expect.poll(failed).toHaveLength(1);
        await tx.execute(sql`select 1`);
      });
      await expect(work).rejects.toThrow();
      expect(failed()[0]).toMatchObject({ level: 50, applicationName: 'clientsearch-client-test', err: expect.anything() });
      expect((await pool.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it('logs an idle connection the server kills at error, and keeps working', async () => {
    const capture = captureLogs();
    const { pool } = connect(inject('databaseUrl'), capture.logger, { applicationName: 'clientsearch-client-test' });
    try {
      const pid = (await pool.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid;
      await withClient(inject('setupDatabaseUrl'), quiet, admin => admin.query('select pg_terminate_backend($1)', [pid]));
      await expect.poll(() => capture.lines().some(line => line.msg === 'Idle database connection failed and was discarded')).toBe(true);
      // Postgres says why it closed the connection (57P01, terminated by an administrator), unless the socket dropped first.
      const failure = capture.lines().find(line => line.level === 50);
      expect(failure).toMatchObject({ applicationName: 'clientsearch-client-test' });
      const err = failure?.err as { type?: string };
      if (err.type === 'DatabaseError') expect(err).toEqual({ type: 'DatabaseError', code: '57P01', severity: 'FATAL' });
      else expect(err).toMatchObject({ message: expect.stringMatching(/ECONNRESET/) as string });
      expect((await pool.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it('gives up on a server that accepts the connection but never answers, after 5 seconds', { timeout: 10_000 }, async () => {
    const sockets: Socket[] = [];
    const silent = createServer(socket => sockets.push(socket));
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    const url = `postgres://app:secret@127.0.0.1:${address.port}/cs?sslmode=disable`;
    const { pool } = connect(url, captureLogs().logger, { applicationName: 'clientsearch-client-test' });
    const started = Date.now();
    try {
      const results = await Promise.allSettled([checkDatabase(pool), withClient(url, quiet, async () => 'connected')]);
      for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/timeout/i) } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      await pool.end();
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  });

  it('fails a query after 20 seconds when an open connection stops answering, and replaces that connection', { timeout: 30_000 }, async () => {
    const target = new URL(inject('databaseUrl'));
    let blackhole = false;
    const sockets: Socket[] = [];
    const proxy = createServer(client => {
      const upstream = connectSocket(Number(target.port || 5432), target.hostname);
      sockets.push(client, upstream);
      client.on('data', chunk => { if (!blackhole) upstream.write(chunk); });
      upstream.on('data', chunk => { if (!blackhole) client.write(chunk); });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (address === null || typeof address === 'string') throw new Error('test proxy has no port');
    const proxied = new URL(target);
    proxied.host = `127.0.0.1:${address.port}`;
    const capture = captureLogs();
    const { pool } = connect(proxied.href, capture.logger, { applicationName: 'clientsearch-client-test', max: 1 });
    try {
      await pool.query('select 1');
      blackhole = true;
      const started = Date.now();
      await expect(pool.query('select 1')).rejects.toThrow('Query read timeout');
      expect(Date.now() - started).toBeGreaterThanOrEqual(19_900);
      expect(Date.now() - started).toBeLessThan(25_000);
      blackhole = false;
      expect((await pool.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
      expect(capture.lines().filter(line => line.msg === 'Database connection opened')).toHaveLength(2);
    } finally {
      await pool.end();
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  });

  it('closes idle connections after 30 seconds', async () => {
    const { pool } = connect(inject('databaseUrl'), captureLogs().logger, { applicationName: 'clientsearch-client-test' });
    expect(pool.options.idleTimeoutMillis).toBe(30000);
    await pool.end();
  });

  it('connects with a password made of URL-reserved characters', async () => {
    const setupUrl = inject('setupDatabaseUrl');
    const role = `cs_reserved_${randomBytes(4).toString('hex')}`;
    const password = "p@ss:w/rd'%x #?&=";
    await withClient(setupUrl, quiet, admin => admin.query(`create role ${role} login password ${admin.escapeLiteral(password)}`));
    try {
      const url = new URL(urlFor(setupUrl, role, 'placeholder', 'postgres'));
      url.password = encodeURIComponent(password);
      const { pool } = connect(url.href, captureLogs().logger, { applicationName: 'clientsearch-client-test' });
      try {
        expect((await pool.query<{ role: string }>('select current_user as role')).rows).toEqual([{ role }]);
      } finally {
        await pool.end();
      }
    } finally {
      await withClient(setupUrl, quiet, admin => admin.query(`drop role ${role}`));
    }
  });
});

describe('closingAfter', () => {
  const url = 'postgres://app:hunter2hunter2@db:5432/cs?sslmode=disable';

  it('returns the work result and closes afterwards', async () => {
    const order: string[] = [];
    const result = await closingAfter(url, quiet, async () => { order.push('work'); return 7; }, async () => { order.push('close'); });
    expect(result).toBe(7);
    expect(order).toEqual(['work', 'close']);
  });

  it('throws the work error, not a close error, and logs the close error at warn without the password', async () => {
    const capture = captureLogs();
    await expect(closingAfter(url, capture.logger, async () => { throw new Error('migration failed'); }, async () => { throw new Error('socket closed'); })).rejects.toThrow('migration failed');
    expect(capture.lines()).toMatchObject([{ level: 40, msg: 'Closing the database connection failed after an earlier error', host: 'db:5432', database: 'cs', role: 'app', err: { message: 'socket closed' } }]);
    expect(capture.raw()).not.toContain('hunter2');
  });

  it('throws a close error when the work succeeded', async () => {
    await expect(closingAfter(url, quiet, async () => 1, async () => { throw new Error('socket closed'); })).rejects.toThrow('socket closed');
  });

  it('still closes after the work fails', async () => {
    let closed = false;
    await expect(closingAfter(url, quiet, async () => { throw new Error('boom'); }, async () => { closed = true; })).rejects.toThrow('boom');
    expect(closed).toBe(true);
  });
});
