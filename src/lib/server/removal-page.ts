import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { REMOVAL_TEXT, type Language } from '../removal-text.js';
import { webDatabase } from './db/web.js';
import { removalTarget, removeFromClientSearch } from './finds/removals.js';
import { formError, readForm } from './forms.js';
import { LIMITS, refusal, waitMinutes } from './limits.js';

/** The form action behind the public removal page, answering in the page's language. */
export function removalAction(language: Language) {
  const text = REMOVAL_TEXT[language];
  const form = z.object({
    target: z
      .string()
      .max(2048, text.tooLong)
      .transform((value, context) => {
        const target = removalTarget(value);
        if (target === undefined) {
          context.addIssue(text.invalid);
          return z.NEVER;
        }
        return target;
      })
  });
  return async (event: RequestEvent) => {
    const read = await readForm(event.request, form);
    if (!read.ok) return read.failure;
    const wait = await refusal(event, [[LIMITS.removals, event.getClientAddress()]]);
    if (wait !== undefined) return formError(429, text.wait(waitMinutes(wait)), { target: read.data.target.normalized });
    const result = await removeFromClientSearch(webDatabase().db, event.locals.log, read.data.target);
    return { removed: { kind: read.data.target.kind, alreadyListed: result.alreadyListed } };
  };
}
