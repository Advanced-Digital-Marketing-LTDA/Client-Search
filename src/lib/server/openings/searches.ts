import { z } from 'zod';
import { countryName } from '../../countries.js';
import { phrasesIn } from '../../search/phrases.js';
import { LONGEST_SEARCH } from '../ai/openings.js';
import { formLine } from '../form-line.js';
import { addSearch, RESULTS_CREDITS, type MapContext } from '../map/searches.js';
import { JOB_COUNTRIES, PAGE_SIZE } from '../search/providers/prismcrawl.js';
import { MOST_PAGES, MOST_WORDS } from '../search/words.js';

/** The most types of business a search takes, and the longest name of one. */
export const MOST_TYPES = 10;
const LONGEST_TYPE = 80;
/** The most credits each search of Google Jobs takes. */
export const SEARCH_CREDITS = MOST_PAGES * RESULTS_CREDITS;

const businessTypes = z
  .string()
  .transform(phrasesIn)
  .pipe(z.array(z.string().max(LONGEST_TYPE, `Use ${LONGEST_TYPE} characters or fewer for each type.`)).max(MOST_TYPES, `Use ${MOST_TYPES} types or fewer.`));

/** What a search looks for. */
const wanted = {
  kind: formLine('Type the service you offer, such as web design.', 80),
  country: z.string().refine(country => JOB_COUNTRIES.includes(country), 'Pick the country to look in.'),
  businessTypes
};

/** What the form must hold for Claude to suggest searches, which it writes in the language of the country. Its own searches may still be empty or wrong. */
export const suggestForm = z.object({ ...wanted, words: z.string() });

/** What the form that makes a search for job openings must hold, the kinds of business and the searches of Google Jobs one on each line. */
export const openingsSearchForm = z.object({
  ...wanted,
  words: z
    .string()
    .transform(phrasesIn)
    .pipe(z.array(z.string().max(LONGEST_SEARCH, `Use ${LONGEST_SEARCH} characters or fewer for each search.`)).min(1, 'Type a search, such as remote freelance web designer jobs.').max(MOST_WORDS, `Use ${MOST_WORDS} searches or fewer.`))
});

/** The most credits a run of a search takes. */
export const creditsFor = ({ words }: { words: readonly string[] }): number => words.length * SEARCH_CREDITS;

/** Saves a search for job openings and begins its first run, or tells why it saved none. */
export const addOpeningsSearch = (context: MapContext, workspaceId: string, search: z.output<typeof openingsSearchForm>) => addSearch(context, workspaceId, { source: 'jobs', ...search, place: countryName(search.country), most: search.words.length * MOST_PAGES * PAGE_SIZE });
