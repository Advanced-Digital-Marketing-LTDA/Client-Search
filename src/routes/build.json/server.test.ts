import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './+server.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /build.json', () => {
  it('reports the build commit', async () => {
    const sha = 'd'.repeat(40);
    vi.stubEnv('SOURCE_COMMIT', sha);
    const response = GET();
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ commit: sha });
  });

  it('reports local on a developer build', async () => {
    vi.stubEnv('SOURCE_COMMIT', 'local');
    expect(await GET().json()).toEqual({ commit: 'local' });
  });

  it('fails the prerender when no commit is set', () => {
    vi.stubEnv('SOURCE_COMMIT', undefined);
    expect(() => GET()).toThrow(/SOURCE_COMMIT: /);
  });

  it('fails the prerender when the commit is not a full SHA', async () => {
    await fc.assert(
      fc.property(fc.string().filter(value => value !== 'local' && !/^[a-fA-F0-9]{40}$/.test(value)), value => {
        vi.stubEnv('SOURCE_COMMIT', value);
        expect(() => GET()).toThrow('SOURCE_COMMIT: must be a full GitHub commit SHA or local');
      }),
      { numRuns: 25 }
    );
  });
});
