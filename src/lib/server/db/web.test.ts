import { describe, expect, inject, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { unreachableUrl } from '../testing/database.js';
import { checkDatabase } from './health.js';
import { closeWebDatabase, connectWebDatabase, webDatabase } from './web.js';

describe('the web database', () => {
  it('refuses use before the server connects it', () => {
    expect(() => webDatabase()).toThrow('The web database was used before the server connected it');
  });

  it('stops startup when the database does not answer, logs where it tried without the password, and stays unconnected', async () => {
    const capture = captureLogs();
    const url = unreachableUrl();
    await expect(connectWebDatabase(url, capture.logger)).rejects.toThrow(/ECONNREFUSED/);
    const target = new URL(url);
    expect(capture.lines()).toMatchObject([{ level: 50, msg: 'Database did not answer at startup', host: target.host, database: target.pathname.slice(1), role: target.username, err: { code: 'ECONNREFUSED' } }]);
    expect(capture.raw()).not.toContain(target.password);
    expect(() => webDatabase()).toThrow('The web database was used before the server connected it');
  });

  it('connects once, proves the database answers and logs it', async () => {
    const capture = captureLogs();
    const [first, second] = await Promise.allSettled([connectWebDatabase(inject('databaseUrl'), capture.logger), connectWebDatabase(inject('databaseUrl'), captureLogs().logger)]);
    expect(second).toMatchObject({ status: 'rejected', reason: { message: 'The web database is already connected or connecting' } });
    if (first.status === 'rejected') throw first.reason;
    const connection = first.value;
    expect(webDatabase()).toBe(connection);
    const target = new URL(inject('databaseUrl'));
    expect(capture.lines()).toMatchObject([{ msg: 'Database connection opened' }, { level: 30, msg: 'Database reachable', host: target.host, database: target.pathname.slice(1), role: target.username }]);
    expect((await connection.pool.query("select current_setting('application_name') as name")).rows).toEqual([{ name: 'clientsearch-web' }]);
    await expect(connectWebDatabase(inject('databaseUrl'), capture.logger)).rejects.toThrow('The web database is already connected or connecting');
  });
});

describe('checkDatabase', () => {
  it('resolves when the database answers', async () => {
    await expect(checkDatabase(webDatabase().pool)).resolves.toBeUndefined();
  });
});

describe('closeWebDatabase', () => {
  it('waits for a query that is running, then leaves no connection to keep the server from ending', async () => {
    const capture = captureLogs();
    const { pool } = webDatabase();
    const client = await pool.connect();
    const running = client.query('select pg_sleep(0.2), 7 as answer').finally(() => client.release());
    await closeWebDatabase(capture.logger);
    expect(pool.totalCount).toBe(0);
    expect((await running).rows).toMatchObject([{ answer: 7 }]);
    await expect(pool.query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
    expect(capture.lines()).toMatchObject([{ level: 30, msg: 'Database connections closed' }]);
  });
});
