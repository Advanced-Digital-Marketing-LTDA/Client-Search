/** A phrase as queries compare it: lower case, with single spaces. */
export const normalPhrase = (phrase: string) => phrase.trim().replace(/\s+/g, ' ').toLowerCase();

/** Whether no phrase of a list is there twice. */
export const unique = (list: readonly string[]) => new Set(list.map(normalPhrase)).size === list.length;

/** The phrases of a list written one on each line, without empty lines or repeats. */
export function phrasesIn(text: string): string[] {
  const phrases = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const phrase = normalPhrase(line);
    if (phrase !== '' && !phrases.has(phrase)) phrases.set(phrase, line.trim());
  }
  return [...phrases.values()];
}

/** Values without repeats in one order, by code unit, which is the same on every server and in every browser. */
export const sortedUnique = <T extends string>(values: readonly T[]) => [...new Set(values)].sort((a, b) => Number(a > b) - Number(a < b));
