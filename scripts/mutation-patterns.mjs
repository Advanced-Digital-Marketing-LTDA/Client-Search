import { matchesGlob } from 'node:path';

/**
 * The pattern that makes Stryker mutate a file. Stryker reads each path as a glob, where the [id] of a route such as
 * src/routes/x/[id]/+server.ts would match one letter, and skips a pattern that matches nothing without failing.
 * @param {string} file
 */
export function patternFor(file) {
  const pattern = file.replace(/[[\]]/g, '[$&]');
  if (!matchesGlob(file, pattern)) throw new Error(`No pattern matches ${file}, so Stryker would skip it`);
  return pattern;
}
