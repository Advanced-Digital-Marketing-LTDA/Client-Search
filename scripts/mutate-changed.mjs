// Runs Stryker on the source files a pull request changes and fails if they score below the threshold or any of them was skipped.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { unmutated } from '../stryker.config.mjs';
import { reportFile } from '../stryker.changed.config.mjs';

const base = process.argv[2];
if (!base) throw new Error('Pass the base commit or branch to compare against, for example origin/main');
const diff = spawnSync('git', ['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', 'src'], { encoding: 'utf8' });
if (diff.error) throw diff.error;
if (diff.status !== 0) throw new Error(`git diff ${base}...HEAD failed with status ${diff.status}: ${diff.stderr}`);
const changed = diff.stdout.split('\n').filter(Boolean);
const isSkipped = file => unmutated.some(pattern => matchesGlob(file, pattern));
const files = changed.filter(file => file.endsWith('.ts') && !isSkipped(file));
const notMutated = changed.filter(file => !files.includes(file) && !file.endsWith('.test.ts'));
if (notMutated.length > 0) {
  console.warn(`WARNING: ${notMutated.length} changed file(s) are not mutation tested; the E2E suite or the container job must cover them:\n${notMutated.join('\n')}`);
}
if (files.length === 0) {
  console.log('No changed TypeScript source files to mutate.');
  process.exit(0);
}
console.log(`Mutating ${files.length} changed file(s):\n${files.join('\n')}`);
// Stryker reads each path as a glob, where the [id] of a route such as src/routes/x/[id]/+server.ts would match one letter.
const patterns = files.map(file => file.replace(/[[\]]/g, '[$&]'));
rmSync(reportFile, { force: true });
const run = spawnSync('npx', ['--no-install', 'stryker', 'run', 'stryker.changed.config.mjs', '--mutate', patterns.join(',')], {
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
if (run.error) throw run.error;
if (run.signal) throw new Error(`Stryker was stopped by ${run.signal}`);
if (run.status !== 0) process.exit(run.status);
const mutated = Object.keys(JSON.parse(readFileSync(reportFile, 'utf8')).files);
const skipped = files.filter(file => !mutated.includes(file));
if (skipped.length > 0) throw new Error(`Stryker did not mutate ${skipped.length} changed file(s):\n${skipped.join('\n')}`);
