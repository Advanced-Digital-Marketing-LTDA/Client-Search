import { randomInt } from 'node:crypto';

/** How people start ordinary talk in any community, which posts to answer are looked for by. None is how someone asks to hire. */
export const OPENERS = [
  'what do you think',
  'does anyone else',
  'any advice',
  'any tips',
  'is it worth it',
  'how do you',
  'why does',
  'can someone explain',
  'help me understand',
  'what happened',
  'first time',
  'beginner question',
  'just finished',
  'lessons learned',
  'biggest mistake',
  'what surprised you',
  'favorite',
  'unpopular opinion',
  'which one is better',
  'what would you do',
  'am I the only one',
  'today I learned',
  'before and after',
  'what is your experience'
] as const;

/** Some of these at random, each once: `most` of them, or all when there are fewer. */
export function sample<T>(items: readonly T[], most: number): T[] {
  const left = [...items];
  return Array.from({ length: Math.min(most, left.length) }, () => left.splice(randomInt(left.length), 1)[0]!);
}

/** What to look for posts by, each once: a keyword alone and then with random ways to start talk, or, without one, only those ways. */
export function looksFor(keyword: string | null, most: number): string[] {
  if (keyword === null) return sample(OPENERS, most);
  return [keyword, ...sample(OPENERS, most - 1).map(opener => `${keyword} ${opener}`)];
}
