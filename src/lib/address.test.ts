import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { addressOf } from './address.js';

it('leads to the page of its parts and holds its query, whatever they are', async () => {
  // A browser reads the parts `.` and `..` as steps between folders.
  const part = fc.string({ unit: 'grapheme', minLength: 1 }).filter(text => !/^\.{1,2}$/.test(text));
  await fc.assert(
    fc.property(fc.array(part, { minLength: 1 }), fc.string({ unit: 'grapheme' }), (parts, client) => {
      const url = new URL(addressOf(parts, { client }), 'https://app.example');
      expect(url.origin).toBe('https://app.example');
      expect(url.pathname.slice(1).split('/').map(decodeURIComponent)).toEqual(parts);
      expect([...url.searchParams]).toEqual([['client', client]]);
    })
  );
  expect(addressOf(['app', 'clients'])).toBe('/app/clients');
});
