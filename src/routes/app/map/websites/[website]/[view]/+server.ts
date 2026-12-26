import { z } from 'zod';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { searchesOwner } from '#lib/server/map/requests.js';
import { pictureOf } from '#lib/server/map/website-leads.js';
import type { RequestHandler } from './$types';

const asked = z.object({ website: z.uuid(), view: z.enum(['desktop', 'phone']) });

/** A picture of a website on the workspace's list. */
export const GET: RequestHandler = async event => {
  const { id: workspaceId } = await searchesOwner(event, 'google');
  const params = asked.safeParse(event.params);
  const picture = params.success ? await pictureOf(webDatabase().db, event.locals.log, { workspaceId, websiteId: params.data.website }, params.data.view) : null;
  if (picture === null) return httpError(event.locals, 404, 'Not Found');
  return new Response(new Uint8Array(picture), { headers: { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache' } });
};
