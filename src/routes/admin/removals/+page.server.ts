import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { signedInAdmin } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { confirmRemoval, pendingRemovals, rejectRemoval } from '#lib/server/finds/removals.js';
import { formError, readForm } from '#lib/server/forms.js';
import { toBrasilia } from '#lib/server/incidents.js';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const decision = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/, 'Choose a request from the list.') });

export const load: PageServerLoad = async event => {
  signedInAdmin(event, appServices().adminEmails);
  const pending = await pendingRemovals(webDatabase().db);
  return { pending: pending.map(removal => ({ ...removal, requestedAt: toBrasilia(removal.requestedAt) })) };
};

/** Runs one decision on the request the form names; a request another admin already decided is a 409. */
async function decide<T>(event: RequestEvent, apply: (hash: string, adminId: string) => Promise<T | undefined>) {
  const { user } = signedInAdmin(event, appServices().adminEmails);
  const form = await readForm(event.request, decision);
  if (!form.ok) return { failure: form.failure };
  const result = await apply(form.data.hash, user.id);
  return result === undefined ? { failure: formError(409, 'This request was already decided.') } : { result };
}

export const actions: Actions = {
  confirm: async event => {
    const outcome = await decide(event, (hash, adminId) => confirmRemoval(webDatabase().db, event.locals.log, hash, adminId));
    return 'failure' in outcome ? outcome.failure : { confirmed: outcome.result };
  },
  reject: async event => {
    const outcome = await decide(event, (hash, adminId) => rejectRemoval(webDatabase().db, event.locals.log, hash, adminId));
    return 'failure' in outcome ? outcome.failure : { rejected: outcome.result };
  }
};
