import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('./mutate-changed.mjs', import.meta.url));

function git(repository: string, ...args: string[]) {
  const done = spawnSync('git', args, { cwd: repository, encoding: 'utf8' });
  expect(done.status, done.stderr).toBe(0);
  return done.stdout;
}

function run(repository: string, base: string) {
  return spawnSync(process.execPath, [script, base], { cwd: repository, encoding: 'utf8' });
}

// `git diff --output=<file>` writes the diff to that file, so a base taken as an option would create one.
it('reads the base as a commit even when it looks like a git option', async () => {
  const repository = mkdtempSync(join(tmpdir(), 'mutate-base-'));
  try {
    git(repository, 'init', '-q');
    git(repository, '-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
    // A real base still works: nothing differs between HEAD and itself.
    expect(run(repository, 'HEAD').status).toBe(0);
    await fc.assert(fc.property(fc.stringMatching(/^[a-z0-9]{1,12}$/), name => {
      expect(run(repository, `--output=${name}`).status).not.toBe(0);
      expect(git(repository, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    }));
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}, 60_000);
