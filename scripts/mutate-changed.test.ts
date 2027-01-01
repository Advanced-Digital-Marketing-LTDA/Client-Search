import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { expect, it } from 'vitest';

function run(base: string) {
  return spawnSync(process.execPath, ['scripts/mutate-changed.mjs', base], { encoding: 'utf8' });
}

// `git diff --output=<file>` writes the diff to that file, so a base taken as an option would create one.
it('reads the base as a commit even when it looks like a git option', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'mutate-base-'));
  try {
    // A real base still works: nothing differs between HEAD and itself.
    expect(run('HEAD').status).toBe(0);
    await fc.assert(fc.property(fc.stringMatching(/^[a-z0-9]{1,12}$/), name => {
      expect(run(`--output=${join(folder, name)}`).status).not.toBe(0);
      expect(readdirSync(folder)).toEqual([]);
    }));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
