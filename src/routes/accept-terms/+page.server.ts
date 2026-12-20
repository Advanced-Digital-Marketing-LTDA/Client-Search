import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { requestContext } from '#lib/server/app.js';
import { safeNext } from '#lib/server/auth/guard.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { acceptTerms, hasAcceptedCurrentTerms, LEGAL_VERSION } from '#lib/server/legal.js';
import type { Actions, PageServerLoad } from './$types';

const PAGE = '/accept-terms';

/** Where to go once the terms are accepted: a same-site path, and never this page, which would loop. */
function nextAfterTerms(value: string | null): string {
  const next = safeNext(value);
  const path = next.split(/[?#]/)[0]!;
  // Walks back over trailing slashes by hand: a /+$ pattern takes quadratic time on a long run of slashes.
  let end = path.length;
  while (path[end - 1] === '/') end -= 1;
  return path.slice(0, end) === PAGE ? '/app' : next;
}

export const load: PageServerLoad = event => {
  const { user } = signedIn(event);
  const next = nextAfterTerms(event.url.searchParams.get('next'));
  if (hasAcceptedCurrentTerms(user)) {
    event.locals.log.debug({ userId: user.id }, 'Terms already accepted; sent on');
    redirect(303, next);
  }
  return { version: LEGAL_VERSION, next, accepted: user.legalVersion };
};

const checked = (message: string) => z.literal('on', { error: message });

const acceptForm = z.object({
  adult: checked('Confirm that you are 18 or older.'),
  accept: checked('Accept the terms and confirm you have read the privacy policy.'),
  next: z.string(),
  /** The version the page showed, so a page left open across a change of terms can't accept the new ones unseen. */
  version: z.string()
});

export const actions: Actions = {
  default: async event => {
    const { user } = signedIn(event);
    const form = await readForm(event.request, acceptForm);
    if (!form.ok) return form.failure;
    if (form.data.version !== LEGAL_VERSION) {
      event.locals.log.warn({ userId: user.id, shown: form.data.version, current: LEGAL_VERSION }, 'Terms acceptance refused: the form was for another version');
      return formError(409, `The terms changed to version ${LEGAL_VERSION} while this page was open. Read them again and accept the current version.`);
    }
    await acceptTerms(webDatabase().db, event.locals.log, requestContext(event), user.id, new Date());
    redirect(303, nextAfterTerms(form.data.next));
  }
};
