import { matchesGlob } from 'node:path';

/**
 * The pattern that makes Stryker mutate a file. Stryker reads each path as a glob, where the [id] of a route such as
 * src/routes/x/[id]/+server.ts would match one letter and a * any name, and skips a pattern that matches nothing without failing.
 * @param {string} file
 */
export function patternFor(file) {
  if (file.includes(',')) throw new Error(`Stryker splits its list of files at commas, so it cannot mutate ${file}`);
  const pattern = file.replace(/[[\]*?]/g, '[$&]');
  if (!matchesGlob(file, pattern)) throw new Error(`No pattern matches ${file}, so Stryker would skip it`);
  return pattern;
}

/**
 * Fails unless Stryker's log says it read as many files as it was given: it only warns about a file it cannot find.
 * @param {string} output
 * @param {number} expected
 */
export function checkEveryFileRead(output, expected) {
  const read = /Instrumented (\d+) source file\(s\)/.exec(output)?.[1];
  if (read === undefined) throw new Error('Stryker did not say how many files it read');
  if (Number(read) !== expected) throw new Error(`Stryker read ${read} of the ${expected} changed files`);
}
