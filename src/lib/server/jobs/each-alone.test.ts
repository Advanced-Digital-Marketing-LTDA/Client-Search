import { expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { eachAlone } from './each-alone.js';

it('does every item’s work though some fail, logs each failure with its item, and then fails with all of them', async () => {
  const logs = captureLogs();
  const done: string[] = [];
  const work = async ({ id }: { id: string }) => {
    if (id.startsWith('bad')) throw new Error(`cannot do ${id}`);
    done.push(id);
  };
  const items = ['bad one', 'good one', 'bad two', 'good two'].map(id => ({ id }));
  const failure = await eachAlone(logs.logger, 'do it', items, work).catch((err: unknown) => err);
  expect(done).toEqual(['good one', 'good two']);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).message).toBe('Failed to do it for 2 of 4');
  expect((failure as AggregateError).errors.map(err => (err as Error).message)).toEqual(['cannot do bad one', 'cannot do bad two']);
  expect(logs.lines().filter(line => line.level === 50)).toEqual(['bad one', 'bad two'].map(id => expect.objectContaining({ what: 'do it', item: { id }, err: expect.objectContaining({ message: `cannot do ${id}` }) })));
  await eachAlone(logs.logger, 'do it', items.filter(({ id }) => !id.startsWith('bad')), work);
  expect(done).toHaveLength(4);
});
