import type { Logger } from 'pino';
import { z } from 'zod';
import { normalPhrase } from '../../search/phrases.js';
import { problemsOf } from './claude.js';

/** A list in parts of at most `size`, each for one call. */
export const inParts = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, at) => list.slice(at * size, (at + 1) * size));

/** The verdicts of an answer that fit, and how the others do not. */
function parted<Verdict>(verdict: z.ZodType<Verdict>, given: readonly unknown[]): { fit: Verdict[]; problems: string[] } {
  const read = given.map(each => verdict.safeParse(each));
  return { fit: read.flatMap(({ data }) => data ?? []), problems: read.flatMap(({ error }) => (error ? [problemsOf(error)] : [])) };
}

/** One verdict for each of this many, which are numbered from 1. Claude is told their whole shape, but one that does not fit is no reason to refuse the others: `fitting` leaves it out. */
export const oneForEach = <Verdict extends { number: number }>(verdict: z.ZodType<Verdict>, many: number) =>
  z
    .array(z.unknown().meta(z.toJSONSchema(verdict)))
    .length(many)
    .refine(
      given => {
        const numbers = parted(verdict, given).fit.map(({ number }) => number);
        return numbers.length > 0 && new Set(numbers).size === numbers.length && numbers.every(number => number >= 1 && number <= many);
      },
      { message: 'does not judge each once' }
    );

/** The verdicts of an answer that fit. The others are counted in the log, with the fields that do not fit and never their values. */
export function fitting<Verdict>(logger: Logger, verdict: z.ZodType<Verdict>, given: readonly unknown[]): Verdict[] {
  const { fit, problems } = parted(verdict, given);
  if (problems.length > 0) logger.warn({ unusable: problems.length, of: given.length, problems }, 'Verdicts left out: they do not fit');
  return fit;
}

/** A text's words in lower case without accents or marks between them, to find a town in it by. */
const wordsOf = (text: string) => ` ${normalPhrase(text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' '))} `;
/** Whether a text names the town a place starts with, such as Campinas in "Campinas, SP". Claude is told, since a town that is also a first name is taken out of what it reads. */
export const namesTown = (text: string, place: string): boolean => wordsOf(text).includes(wordsOf(place.split(',', 1).join()));
