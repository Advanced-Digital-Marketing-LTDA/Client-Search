import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Scans every tracked file. A failed listing throws, so the scan can never pass having checked nothing.
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
if (files.length === 0) throw new Error('git ls-files listed no files to scan');
const secretlint = join(dirname(createRequire(import.meta.url).resolve('secretlint/package.json')), 'bin', 'secretlint.js');
const scan = spawnSync(process.execPath, [secretlint, ...files], { stdio: 'inherit' });
if (scan.error) throw scan.error;
process.exit(scan.status ?? 1);
