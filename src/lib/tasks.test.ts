import { expect, it } from 'vitest';
import { searchNames, tasksText } from './tasks.js';
import { dayText } from './text.js';

it('says how many tasks a day brought, and that no other find was there when they are fewer than asked for', () => {
  const said = (wanted: number, picked: number) => tasksText({ wanted, picked });
  expect([said(1, 1), said(3, 3)]).toEqual(['1 sales task.', '3 sales tasks.']);
  expect(said(3, 1)).toBe('1 of 3 sales tasks: there was no other find to pick.');
  expect(said(1, 0)).toBe('No sales tasks: there was no find to pick.');
});

it('says which searches of a client are paused', () => {
  expect(searchNames([{ name: 'Pools', paused: false }, { name: 'Spas', paused: true }])).toBe('Pools and Spas (paused)');
});

it('writes a day as itself wherever the server runs', () => {
  expect(dayText('2026-12-23')).toBe('Wednesday, Dec 23, 2026');
});
