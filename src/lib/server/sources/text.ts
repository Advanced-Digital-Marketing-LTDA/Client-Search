const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const ENTITY = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi;
const BREAK = /<br\s*\/?>|<\/?p(?:\s[^>]*)?>/gi;
const WORD = /[\p{L}\p{N}]+/gu;

// Every `<` opens a tag, up to the next `>` or the end: both sources send a literal `<` as `&lt;`, so a tag cut off before
// its `>` is still a tag.
function withoutTags(html: string): string {
  const [text, ...tagged] = html.split("<");
  return (
    text +
    tagged
      .map((part) => {
        const end = part.indexOf(">");
        return end === -1 ? "" : part.slice(end + 1);
      })
      .join("")
  );
}

function decoded(
  entity: string,
  decimal: string | undefined,
  hex: string | undefined,
  named: string | undefined,
): string {
  if (named !== undefined) return ENTITIES[named.toLowerCase()] ?? entity;
  const code = decimal === undefined ? Number(`0x${hex}`) : Number(decimal);
  return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
}

/**
 * The text of a post's HTML, as Hacker News and Mastodon send it: a line break for each `<br>` and paragraph edge, no
 * tags, entities decoded, and spaces gathered.
 */
export function plainText(html: string): string {
  return withoutTags(html.replace(BREAK, "\n"))
    .replace(ENTITY, decoded)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}

// Compatibility forms first, so the 𝗯𝗼𝗹𝗱 and ｗｉｄｅ letters posts use read as plain ones; upper case, so ß matches ss.
const folded = (text: string) => text.normalize("NFKC").toUpperCase();
const wordsOf = (text: string) => new Set(folded(text).match(WORD));

/** Whether the text holds the phrase as it is written, in any case and any styled form of its letters. */
export const holdsPhrase = (text: string, phrase: string) =>
  folded(text).includes(folded(phrase));

/** Whether the text holds a word at all: a phrase of only signs would match every post. */
export const holdsWord = (text: string) => wordsOf(text).size > 0;

/** Whether the text holds every word of the buyer phrase, in any order, any case and any styled form of its letters. */
export function hasEveryWord(text: string, phrase: string): boolean {
  const words = wordsOf(text);
  return [...wordsOf(phrase)].every((word) => words.has(word));
}
