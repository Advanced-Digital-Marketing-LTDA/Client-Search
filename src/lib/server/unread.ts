import { z } from 'zod';

/** Why text a page sent as JSON does not fit its schema, for the logs: where it does not and how, never what it holds, which the error of text that is not JSON quotes. */
export const whyUnread = (err: unknown) => (err instanceof z.ZodError ? err.issues.map(({ path, code }) => `${path.join('.')}: ${code}`) : 'not JSON');
