import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

const original = process.env.SOURCE_COMMIT;

async function loadWith(commit: string | undefined) {
  vi.resetModules();
  if (commit === undefined) delete process.env.SOURCE_COMMIT;
  else process.env.SOURCE_COMMIT = commit;
  return import('./+server.js');
}

afterEach(() => {
  if (original === undefined) delete process.env.SOURCE_COMMIT;
  else process.env.SOURCE_COMMIT = original;
});

describe('GET /build.json', () => {
  it('reports the build commit', async () => {
    const sha = 'd'.repeat(40);
    const { GET } = await loadWith(sha);
    const response = GET();
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ commit: sha });
  });

  it('reports local when no commit is set', async () => {
    const { GET } = await loadWith(undefined);
    expect(await GET().json()).toEqual({ commit: 'local' });
  });

  it('refuses to build with a commit that is not a full SHA', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1 }).filter(value => value !== 'local' && !/^[a-f0-9]{40}$/i.test(value)), async value => {
        await expect(loadWith(value)).rejects.toThrow('SOURCE_COMMIT must be a full GitHub commit SHA or local');
      }),
      { numRuns: 25 }
    );
  });
});
