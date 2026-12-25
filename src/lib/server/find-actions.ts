import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { actionForm, markDone, undoDone, type Target } from './actions.js';
import { appServices } from './app.js';
import { REPLY_CREDITS, replyIdea, type ReplyIdea } from './assistant.js';
import { signedIn } from './auth/requests.js';
import { holdWorkspace } from './billing/credits.js';
import { assistantContext, claudeProblem, missingKeys } from './claude-requests.js';
import { holdCommunityOf, lockOf, type Place } from './communities.js';
import type { Database, Queryable } from './db/client.js';
import { webDatabase } from './db/web.js';
import { fieldError, formError, readForm } from './forms.js';
import { keepFind, markFind, searchThatFound, unhideFind } from './finds.js';
import { limitForm, LIMITS } from './limits.js';
import { rateFind } from './runner/scoring.js';
import { takesCredits } from './search-builder.js';
import { ownWorkspace, type OwnedWorkspace } from './workspaces.js';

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

const GONE = 'That find is not there any more.';

/** Makes a change to a find of the signed-in user's own workspace, named as `did` for the page to say what was done. */
export async function changeFind<T extends string>(event: Pick<RequestEvent, 'locals'>, findId: string, did: T, change: FindChange, gone = GONE) {
  const workspace = await ownWorkspace(event, 'finds');
  if (!(await change(webDatabase().db, event.locals.log, workspace.id, findId, new Date()))) {
    event.locals.log.warn({ workspaceId: workspace.id, findId, change: did }, 'Find not changed: the workspace has no such find, or it was not marked done, or the search a mark needs is gone');
    return formError(404, gone);
  }
  return { did };
}

/** Marks a find relevant or not to the search that brought it, which scores its later finds by it. */
export function rateAction(event: Pick<RequestEvent, 'locals'>, findId: string, relevant: boolean) {
  const rate: FindChange = async (db, logger, workspaceId, findId, now) => {
    const searchId = await searchThatFound(db, logger, workspaceId, findId);
    return searchId !== null && rateFind(db, logger, workspaceId, { searchId, findId, relevant }, now);
  };
  return changeFind(event, findId, relevant ? 'relevant' : 'irrelevant', rate, 'That find, or the search that brought it, is not there any more.');
}

const FINAL = 'This is in a report that is final, so it stays as it is.';

/** Refuses to do something about a locked find. */
function refuseLocked({ locals }: Pick<RequestEvent, 'locals'>, find: { workspaceId: string; findId: string }, { id, name, ratio, ordinary }: Place) {
  locals.log.warn({ ...find, communityId: id }, 'Nothing done about a find: it is locked');
  return formError(409, `This find is locked until you have done ${ratio} ordinary interactions in ${name}. You have done ${ordinary}.`);
}

/** Marks a find of the signed-in user's own workspace done with what its form says they did, or changes what it said before. A locked one is refused, since marking it done would open its link. */
export async function doneAction(event: Pick<RequestEvent, 'request' | 'locals'>, findId: string) {
  const workspace = await ownWorkspace(event, 'finds');
  const form = await readForm(event.request, actionForm);
  if (!form.ok) return form.failure;
  const target = { workspaceId: workspace.id, findId };
  return webDatabase().db.transaction(async tx => {
    await holdWorkspace(tx, workspace.id);
    // Of two finds marked done at once, the second then sees that the first used up the ordinary interactions.
    await holdCommunityOf(tx, workspace.id, findId);
    const lock = await lockOf(tx, event.locals.log, workspace.id, findId);
    return lock ? refuseLocked(event, target, lock) : markTarget(event, target, form.data, { db: tx, gone: GONE });
  });
}

/** Marks a find or an ordinary post of a workspace done as a form said, or tells why not; `gone` says that it is not there. */
export async function markTarget(event: Pick<RequestEvent, 'locals'>, target: Target, { type, client, link }: z.infer<typeof actionForm>, { db, gone }: { db: Queryable; gone: string }) {
  const marked = await markDone({ db, logger: event.locals.log, now: new Date() }, target, { type, clientId: client, ownUrl: link });
  if (marked === 'done') return { did: 'done' as const };
  event.locals.log.warn({ ...target, clientId: client, why: marked }, 'Not marked done');
  // With the post, whose own form on a page of many then shows the refusal.
  const typed = { ...('postId' in target ? { post: target.postId } : {}), type, link: link ?? '' };
  switch (marked) {
    case 'missing':
      return formError(404, gone);
    case 'no-client':
      return fieldError(409, 'client', 'That client is not there any more. Reload the page and pick another.', typed);
    case 'client-final':
      return fieldError(409, 'client', 'That client’s report of the month you did this in is final. Pick another client.', typed);
    case 'final':
      return formError(409, FINAL);
  }
}

/** Forgets what the signed-in user did about a find of their own workspace. */
export async function undoAction(event: Pick<RequestEvent, 'locals'>, findId: string) {
  return undoTarget(event, { workspaceId: (await ownWorkspace(event, 'finds')).id, findId }, 'That find is not marked done any more.');
}

/** Forgets what the user did about a find or an ordinary post of a workspace, or tells why not; `gone` says that it is not marked done. */
export async function undoTarget(event: Pick<RequestEvent, 'locals'>, target: Target, gone: string) {
  const undone = await undoDone(webDatabase().db, event.locals.log, target);
  if (undone === 'undone') return { did: 'undo' as const };
  event.locals.log.warn({ ...target, why: undone }, 'Not undone');
  return undone === 'final' ? formError(409, FINAL) : formError(404, gone);
}

/** What the user is told when a find gets no reply idea. */
function noReply(why: Extract<ReplyIdea, string>, workspace: OwnedWorkspace) {
  switch (why) {
    case 'missing':
      return formError(404, GONE);
    case 'writing':
      return formError(409, 'This reply idea is already being written. Reload the page in a minute.');
    case 'no-key':
      return formError(409, missingKeys(workspace, ['Claude']));
    case 'no-credits':
      return formError(409, `You have no credits left. A reply idea takes ${REPLY_CREDITS}.`);
    case 'declined':
      return formError(422, `Claude could not write a reply idea for this find.${takesCredits(appServices().keys, workspace) ? ' No credit was taken.' : ''}`);
  }
}

/** Has Claude write a reply idea to a find of the signed-in user's own workspace, or gives the one it wrote before. */
export async function replyAction(event: Pick<RequestEvent, 'getClientAddress' | 'request' | 'locals' | 'setHeaders'>, findId: string) {
  const { user } = signedIn(event);
  const workspace = await ownWorkspace(event, 'finds');
  const lock = await lockOf(webDatabase().db, event.locals.log, workspace.id, findId);
  if (lock) return refuseLocked(event, { workspaceId: workspace.id, findId }, lock);
  const limited = await limitForm(event, [[LIMITS.replies, user.id]]);
  if (limited) return limited;
  try {
    const idea = await replyIdea(assistantContext(event), workspace.id, findId);
    if (typeof idea === 'object') return { reply: idea.text };
    return noReply(idea, workspace);
  } catch (err) {
    const { status, message } = claudeProblem(event.locals.log, err, workspace, 'Try again in a minute.');
    return formError(status, message);
  }
}
