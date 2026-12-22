import { expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { eachAlone } from './each-alone.js';

const going = new AbortController().signal;

it('does every item’s work though some fail, logs each failure with its item, and then fails with all of them', async () => {
  const logs = captureLogs();
  const done: string[] = [];
  const work = async ({ id }: { id: string }) => {
    if (id.startsWith('bad')) throw new Error(`cannot do ${id}`);
    done.push(id);
  };
  const items = ['bad one', 'good one', 'bad two', 'good two'].map(id => ({ id }));
  const failure = await eachAlone(logs.logger, 'do it', items, going, work).catch((err: unknown) => err);
  expect(done).toEqual(['good one', 'good two']);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).message).toBe('Failed to do it for 2 of 4');
  expect((failure as AggregateError).errors.map(err => (err as Error).message)).toEqual(['cannot do bad one', 'cannot do bad two']);
  expect(logs.lines().filter(line => line.level === 50)).toEqual(['bad one', 'bad two'].map(id => expect.objectContaining({ what: 'do it', item: { id }, err: expect.objectContaining({ message: `cannot do ${id}` }) })));
  await eachAlone(logs.logger, 'do it', items.filter(({ id }) => !id.startsWith('bad')), going, work);
  expect(done).toHaveLength(4);
});

it('begins no further item once it is told to stop, says how many are left, and fails', async () => {
  const logs = captureLogs();
  const stop = new AbortController();
  const done: number[] = [];
  const work = async (item: number) => {
    done.push(item);
    if (item === 2) stop.abort(new Error('the lease ran out'));
  };
  await expect(eachAlone(logs.logger, 'do it', [1, 2, 3, 4, 5], stop.signal, work)).rejects.toThrow('the lease ran out');
  expect(done).toEqual([1, 2]);
  expect(logs.lines().filter(line => line.level === 50)).toEqual([expect.objectContaining({ what: 'do it', done: 2, left: 3, failed: 0 })]);
});
