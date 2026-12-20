import { authDepsFor } from '#lib/server/app.js';
import { RECENT_SIGN_IN_MESSAGE, recentlySignedIn } from '#lib/server/auth/requests.js';
import { httpError } from '#lib/server/http-error.js';
import { accountExport } from '#lib/server/privacy.js';
import type { RequestHandler } from './$types';

/** Downloads a copy of the account's data as JSON. It holds the access and security logs, so it needs a recent sign-in. */
export const GET: RequestHandler = async event => {
  const deps = authDepsFor(event);
  const current = recentlySignedIn(event, deps.now);
  if (!current) httpError(event.locals, 403, RECENT_SIGN_IN_MESSAGE);
  const data = await accountExport(deps, current.user);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="clientsearch-data-${deps.now.toISOString().slice(0, 10)}.json"`,
      'cache-control': 'no-store'
    }
  });
};
