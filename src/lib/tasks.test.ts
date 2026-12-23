import { expect, it } from 'vitest';
import { tasksText } from './tasks.js';
import { dayText } from './text.js';

it('says how many tasks a day brought, and why when they are fewer than asked for', () => {
  const said = (wanted: number, picked: number) => tasksText({ wanted, picked });
  expect([said(1, 1), said(3, 3)]).toEqual(['1 sales task.', '3 sales tasks.']);
  expect(said(3, 1)).toBe('1 of 3 sales tasks: its searches had no other new find that scored high enough.');
  expect(said(1, 0)).toBe('No sales tasks: its searches had no new find that scored high enough.');
});

it('writes a day as itself wherever the server runs', () => {
  expect(dayText('2026-12-23')).toBe('Wednesday, Dec 23, 2026');
});
