// Runs Stryker on the source files a pull request changes and fails if any mutant in them survives.
import { spawnSync } from 'node:child_process';

const base = process.argv[2];
if (!base) throw new Error('Pass the base commit or branch to compare against, for example origin/main');
const diff = spawnSync('git', ['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', 'src/lib'], { encoding: 'utf8' });
if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
const files = diff.stdout.split('\n').filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'src/lib/server/log.ts');
if (files.length === 0) {
  console.log('No changed source files under src/lib to mutate.');
  process.exit(0);
}
console.log(`Mutating ${files.length} changed file(s):\n${files.join('\n')}`);
const run = spawnSync('npx', ['--no-install', 'stryker', 'run', 'stryker.changed.config.mjs', '--mutate', files.join(',')], {
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
if (run.error) throw run.error;
process.exit(run.status ?? 1);
