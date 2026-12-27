import { z } from 'zod';
import { normalPhrase } from '../../search/phrases.js';

/** A list in parts of at most `size`, each for one call. */
export const inParts = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, at) => list.slice(at * size, (at + 1) * size));

/** One verdict for each of this many, which are numbered from 1. */
export const oneForEach = <Verdict extends { number: number }>(verdict: z.ZodType<Verdict>, many: number) =>
  z
    .array(verdict)
    .length(many)
    .refine(list => new Set(list.map(({ number }) => number)).size === many && list.every(({ number }) => number >= 1 && number <= many), { message: 'does not judge each once' });

/** A text's words in lower case without accents or marks between them, to find a town in it by. */
const wordsOf = (text: string) => ` ${normalPhrase(text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' '))} `;
/** Whether a text names the town a place starts with, such as Campinas in "Campinas, SP". Claude is told, since a town that is also a first name is taken out of what it reads. */
export const namesTown = (text: string, place: string): boolean => wordsOf(text).includes(wordsOf(place.split(',', 1).join()));
