/** A phrase as queries compare it: lower case, with single spaces. */
export const normalPhrase = (phrase: string) => phrase.trim().replace(/\s+/g, ' ').toLowerCase();

/** The phrases of a list written one on each line, without empty lines or repeats. */
export function phrasesIn(text: string): string[] {
  const phrases = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const phrase = normalPhrase(line);
    if (phrase !== '' && !phrases.has(phrase)) phrases.set(phrase, line.trim());
  }
  return [...phrases.values()];
}
