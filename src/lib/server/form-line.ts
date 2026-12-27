import { z } from 'zod';

// Apart from forms.ts, which needs SvelteKit: the worker reads this too, and its image holds no SvelteKit.
/** One line of text a form must hold. */
export const formLine = (missing: string, longest: number) => z.string().trim().min(1, missing).max(longest, `Use ${longest} characters or fewer.`);
