// Runs Stryker on the source files a pull request changes and fails if they score below the threshold or Stryker skips one.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { matchesGlob } from 'node:path';
import { unmutated } from '../stryker.config.mjs';
import { checkEveryFileRead, patternFor } from './mutation-patterns.mjs';

const base = process.argv[2];
if (!base) throw new Error('Pass the base commit or branch to compare against, for example origin/main');
const diff = spawnSync('git', ['diff', '--name-only', '--diff-filter=AMR', '--end-of-options', `${base}...HEAD`, '--', 'src'], { encoding: 'utf8' });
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
// Started without npx, which passes arguments through a shell that turns an escaped [id] back into a plain one.
const stryker = spawn(process.execPath, ['node_modules/@stryker-mutator/core/bin/stryker.js', 'run', 'stryker.changed.config.mjs', '--mutate', files.map(patternFor).join(',')], { stdio: ['inherit', 'pipe', 'inherit'] });
let output = '';
stryker.stdout.setEncoding('utf8').on('data', chunk => {
  output += chunk;
  process.stdout.write(chunk);
});
const [status, signal] = await once(stryker, 'close');
if (signal) throw new Error(`Stryker was stopped by ${signal}`);
if (status !== 0) process.exit(status);
checkEveryFileRead(output, files.length);
