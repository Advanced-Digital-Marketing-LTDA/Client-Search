import { z } from 'zod';
import { COUNTRIES } from '../../countries.js';
import { besides, phrasesIn } from '../../search/phrases.js';
import { formLine } from '../form-line.js';
import { addSearch, RESULTS_CREDITS, type MapContext } from '../map/searches.js';
import { PAGE_SIZE } from '../search/providers/prismcrawl.js';
import { MOST_PAGES, MOST_WORDS } from '../search/words.js';
import { companyPlace, companyWord, LONGEST_PLACE, LONGEST_WORD } from './search.js';

/** The most other words a search takes besides the kind of company. */
export const MOST_OTHER_WORDS = MOST_WORDS - 1;
/** The most credits each word takes. */
export const WORD_CREDITS = MOST_PAGES * RESULTS_CREDITS;

/** What a search looks for. */
const sought = {
  kind: formLine('Type a kind of company, such as print shop.', LONGEST_WORD).pipe(companyWord),
  place: formLine('Type a place, such as Austin, TX.', LONGEST_PLACE).pipe(companyPlace)
};

/** What the form must hold for Claude to suggest words. The country and the words may still be empty or wrong, and are kept as typed. */
export const suggestForm = z.object({ ...sought, country: z.string(), words: z.string() });

/** What the form that makes a search of Instagram must hold, the other words one on each line. */
export const instagramSearchForm = z.object({
  ...sought,
  country: z.string().refine(country => COUNTRIES.includes(country), 'Pick the country the place is in.'),
  words: z
    .string()
    .transform(phrasesIn)
    .pipe(z.array(z.string().max(LONGEST_WORD, `Use ${LONGEST_WORD} characters or fewer for each word.`)).max(MOST_OTHER_WORDS, `Use ${MOST_OTHER_WORDS} other words or fewer.`))
});

/** The most credits a run of a search takes. */
export const creditsFor = (search: { kind: string; words: readonly string[] }): number => (1 + besides(search.kind, search.words).length) * WORD_CREDITS;

/** Saves a search of Instagram and begins its first run, or tells why it saved none. */
export function addInstagramSearch(context: MapContext, workspaceId: string, { kind, place, country, words }: z.output<typeof instagramSearchForm>) {
  const others = besides(kind, words);
  return addSearch(context, workspaceId, { source: 'instagram', kind, place, country, words: others, most: (1 + others.length) * MOST_PAGES * PAGE_SIZE });
}
