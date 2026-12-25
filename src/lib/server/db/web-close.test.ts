import { expect, inject, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { closeWebDatabase, connectWebDatabase } from './web.js';

it('waits for a query that is running, leaves no connection to keep the server from ending, and logs a close that fails', async () => {
  const { pool } = await connectWebDatabase(inject('databaseUrl'), captureLogs().logger);
  const client = await pool.connect();
  const running = client.query('select pg_sleep(0.2), 7 as answer').finally(() => client.release());
  const capture = captureLogs();
  await closeWebDatabase(capture.logger);
  expect(pool.totalCount).toBe(0);
  expect((await running).rows).toMatchObject([{ answer: 7 }]);
  await expect(pool.query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
  expect(capture.lines()).toMatchObject([{ level: 30, msg: 'Database connections closed' }]);

  const failed = captureLogs();
  await expect(closeWebDatabase(failed.logger)).rejects.toThrow('Called end on pool more than once');
  expect(failed.lines()).toMatchObject([{ level: 50, err: { message: 'Called end on pool more than once' }, msg: 'Database connections could not be closed' }]);
});
