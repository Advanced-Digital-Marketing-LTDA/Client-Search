import type { RequestEvent } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { businessOf } from '#lib/server/business.js';
import { assistantContext, claudeProblem, missingKeys, stoppedMessage } from '#lib/server/claude-requests.js';
import { clientsOf } from '#lib/server/clients.js';
import { communityWith } from '#lib/server/communities.js';
import { webDatabase } from '#lib/server/db/web.js';
import { markTarget, undoTarget } from '#lib/server/find-actions.js';
import { formError, readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { limitForm, LIMITS } from '#lib/server/limits.js';
import { answeredForm, clientIn, dismissPost, postForm, postsOf, postsService, refreshPosts, topicForm, waitingElsewhere, type Refreshed } from '#lib/server/ordinary.js';
import { pathId } from '#lib/server/path-id.js';
import { SearchStopped } from '#lib/server/search/run.js';
import { takesCredits } from '#lib/server/search-builder.js';
import { ownWorkspace, type OwnedWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'communities');
  const { db } = webDatabase();
  const { log } = event.locals;
  const community = await communityWith(db, log, workspace.id, pathId(event));
  if (!community) httpError(event.locals, 404, 'Not Found');
  const service = await postsService(db, log, appServices().keys, workspace.id);
  const industry = (await businessOf(db, log, workspace.id))?.industry ?? null;
  const clients = (await clientsOf(db, log, workspace.id)).map(({ id, name }) => ({ id, name }));
  // The client whose page the user came from, whose tasks may be in another community of the platform.
  const from = clients.find(({ id }) => id === event.url.searchParams.get('client'))?.id;
  const elsewhere = await waitingElsewhere(db, log, { workspaceId: workspace.id, communityId: community.id, platform: community.platform.key });
  return { community, clients, from, forClient: from ?? (await clientIn(db, log, workspace.id, community.id)), elsewhere, ...(await postsOf(db, log, workspace.id, community.id)), stealth: workspace.stealth, credits: service?.credits ?? 0, topic: community.topic ?? industry ?? '', now: new Date() };
};

/** What a search that brought nothing says of credits: they are taken only where the app's keys run it. */
const unspent = (workspace: OwnedWorkspace) => (takesCredits(appServices().keys, workspace) ? ' No credits were taken.' : '');

const GONE = 'That post is not on your list any more.';

/** What is missing when no search service can look for ordinary posts: the app's key, or the user's own. */
const noService = (workspace: OwnedWorkspace) => (takesCredits(appServices().keys, workspace) ? 'No search service that finds ordinary posts is available yet.' : 'Save the key of a search service that covers the whole web in Provider keys first, such as Perplexity or Brave.');

/** What the user is told when no ordinary posts were looked for, or none were kept. */
function notLooked(why: Extract<Refreshed, string>, workspace: OwnedWorkspace, topic: string) {
  const told = (status: number, message: string) => formError(status, message, { topic });
  switch (why) {
    case 'missing':
      return told(404, 'That community is not there any more.');
    case 'busy':
      return told(409, 'A search for posts here is still running. Reload the page in a minute.');
    case 'no-search-key':
      return told(409, noService(workspace));
    case 'no-claude-key':
      return told(409, missingKeys(workspace, ['Claude']));
    case 'no-credits':
      return told(409, 'You have too few credits left for this search.');
    case 'declined':
      return told(422, `Claude could not pick posts from what this search found. Reword what you can talk about and try again.${unspent(workspace)}`);
    case 'lost':
      return told(503, `This search took too long, so its posts were not kept. Try again.${unspent(workspace)}`);
  }
}

/** Looks for ordinary posts in the community. */
async function refresh(event: RequestEvent) {
  const { user } = signedIn(event);
  const workspace = await ownWorkspace(event, 'communities');
  const communityId = pathId(event);
  const form = await readForm(event.request, topicForm);
  if (!form.ok) return form.failure;
  const { topic } = form.data;
  const limited = await limitForm(event, [[LIMITS.ordinaryPosts, user.id]], { topic });
  if (limited) return limited;
  try {
    const refreshed = await refreshPosts({ ...assistantContext(event), search: appServices().search }, workspace.id, communityId, topic);
    return typeof refreshed === 'string' ? notLooked(refreshed, workspace, topic) : refreshed;
  } catch (err) {
    if (err instanceof SearchStopped) return formError(503, stoppedMessage(err, workspace, 'No credits were taken.'), { topic });
    const { status, message } = claudeProblem(event.locals.log, err, workspace, `Try again in a minute.${unspent(workspace)}`);
    return formError(status, message, { topic });
  }
}

export const actions: Actions = {
  refresh,
  done: async event => {
    const workspace = await ownWorkspace(event, 'communities');
    const form = await readForm(event.request, answeredForm);
    if (!form.ok) return form.failure;
    const { post, ...fields } = form.data;
    return markTarget(event, { workspaceId: workspace.id, postId: post }, fields, { db: webDatabase().db, gone: GONE });
  },
  undo: async event => {
    const workspace = await ownWorkspace(event, 'communities');
    const form = await readForm(event.request, postForm);
    return form.ok ? undoTarget(event, { workspaceId: workspace.id, postId: form.data.post }, 'That post is not marked done any more.') : form.failure;
  },
  dismiss: async event => {
    const workspace = await ownWorkspace(event, 'communities');
    const form = await readForm(event.request, postForm);
    if (!form.ok) return form.failure;
    const { post } = form.data;
    if (await dismissPost({ db: webDatabase().db, logger: event.locals.log, now: new Date() }, { workspaceId: workspace.id, postId: post })) return { did: 'dismiss' as const };
    event.locals.log.warn({ workspaceId: workspace.id, postId: post }, 'Post not taken off the list: the workspace has no such post to answer');
    return formError(404, GONE);
  }
};
