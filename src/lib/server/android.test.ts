import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { packageNameOf } from './android.js';

const host = fc.domain();

describe('the name of the Android app', () => {
  it('is one Android takes for any host, and another for each, also when they differ by a letter in front or by their dashes', async () => {
    await fc.assert(
      fc.property(host.chain(one => fc.tuple(fc.constant(one), fc.oneof(host, fc.constantFrom('n', 'n-', 'n--').map(front => front + one), fc.constant(one.replaceAll('-', ''))))), ([one, other]) => {
        const name = packageNameOf(`https://${one}`);
        expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/);
        expect(name.split('.')).toHaveLength(one.split('.').length + 1);
        expect(packageNameOf(`https://${other}`) === name).toBe(one.toLowerCase() === other.toLowerCase());
      })
    );
  });

  it('is the host backwards', () => {
    expect(packageNameOf('https://app.client-search.example')).toBe('example.client_search.app.clientsearch');
    expect(packageNameOf('https://4.example:8443')).toBe('example.N4.clientsearch');
    expect(packageNameOf('https://4.client-search.example')).toBe('example.client_search.N4.clientsearch');
    expect(packageNameOf('http://localhost:3000')).toBe('localhost.clientsearch');
  });
});
