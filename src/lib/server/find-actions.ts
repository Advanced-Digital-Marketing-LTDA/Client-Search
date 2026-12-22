import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';
import type { Database } from './db/client.js';
import { webDatabase } from './db/web.js';
import { formError } from './forms.js';
import { keepFind, markFind, unhideFind } from './finds.js';
import { ownWorkspace } from './workspaces.js';

/** A change to one find of a workspace; false when the workspace has no such find. */
type FindChange = (db: Database, logger: Logger, workspaceId: string, findId: string, now: Date) => Promise<boolean>;

/** The changes a find's buttons make, by the action each posts to. */
export const FIND_BUTTONS = {
  save: (db, logger, workspaceId, findId, now) => keepFind(db, logger, workspaceId, findId, true, now),
  unsave: (db, logger, workspaceId, findId, now) => keepFind(db, logger, workspaceId, findId, false, now),
  hide: (db, logger, workspaceId, findId, now) => markFind(db, logger, workspaceId, findId, { status: 'hidden' }, now),
  unhide: unhideFind
} satisfies Record<string, FindChange>;
export type FindButton = keyof typeof FIND_BUTTONS;

/** Makes a change to a find of the signed-in user's own workspace, named as `did` for the page to say what was done. */
export async function changeFind<T extends string>(event: Pick<RequestEvent, 'locals'>, findId: string, did: T, change: FindChange) {
  const workspace = await ownWorkspace(event, 'finds');
  if (!(await change(webDatabase().db, event.locals.log, workspace.id, findId, new Date()))) {
    event.locals.log.warn({ workspaceId: workspace.id, findId, change: did }, 'Find not changed: the workspace has no such find');
    return formError(404, 'That find is not there any more.');
  }
  return { did };
}
