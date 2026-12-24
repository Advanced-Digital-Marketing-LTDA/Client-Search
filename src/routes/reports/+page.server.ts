import { z } from 'zod';
import { linkToken } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { sharedReport } from '#lib/server/reports.js';
import type { PageServerLoad } from './$types';

/** Shows the report a client's link shares, without signing in. The key is in the query, which no log holds. */
export const load: PageServerLoad = async ({ url, locals, setHeaders }) => {
  // A kept copy would outlive the link.
  setHeaders({ 'cache-control': 'no-store' });
  const key = z.uuid().safeParse(linkToken(url).token);
  const report = key.success ? await sharedReport(webDatabase().db, locals.log, key.data) : null;
  if (report) return { report };
  locals.log.warn({ why: key.success ? 'no report has the key' : 'the key is not one' }, 'Shared report not shown');
  httpError(locals, 404, 'This link shows no report. It may have been turned off.');
};
