import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';
import { ClaudeKeyRefused, ClaudeModelRefused, ClaudeTooSlow, ClaudeUnavailable } from './ai/claude.js';
import { appServices } from './app.js';
import { ASSISTANT_TIMEOUT_MS, type AssistantContext } from './assistant.js';
import { webDatabase } from './db/web.js';
import { UnreadableKey } from './providers/keys.js';
import { takesCredits } from './search-builder.js';
import type { SearchStopped } from './search/run.js';
import type { OwnedWorkspace } from './workspaces.js';

/** What Claude is asked with for someone who waits for the answer; it stops when they leave. */
export function assistantContext(event: Pick<RequestEvent, 'locals' | 'request'>): AssistantContext {
  const { keys, claude } = appServices();
  return { db: webDatabase().db, logger: event.locals.log, keys, claude, timeoutMs: ASSISTANT_TIMEOUT_MS, signal: event.request.signal, clock: () => new Date() };
}

/** How a workspace gets a key it is missing: by saving it, or, where the app's keys run its plan, only by waiting for the app to have it. */
export function missingKeys(workspace: OwnedWorkspace, names: readonly string[]): string {
  const named = names.join(' and ');
  const [be, key] = names.length === 1 ? ['is', 'key'] : ['are', 'keys'];
  return takesCredits(appServices().keys, workspace) ? `${named} ${be} not available yet.` : `Save your ${named} ${key} in Provider keys first.`;
}

/** What the user can do about a search service that failed; `unspent` says what the failure did not use up on the app's keys. */
export function stoppedMessage(err: SearchStopped, workspace: OwnedWorkspace, unspent: string): string {
  const stopped = `${err.provider} could not run the search.`;
  if (takesCredits(appServices().keys, workspace)) return `${stopped} Try again in a minute. ${unspent}`;
  return err.keyRefused ? `${stopped} Check your ${err.provider} key in Provider keys, or try again in a minute.` : `${stopped} Try again in a minute.`;
}

/** What the user can do about a failed ask of Claude, whose error has been logged; any error they can do nothing about is thrown on. */
export function claudeProblem(logger: Logger, err: unknown, workspace: OwnedWorkspace, whenDown: string): { status: number; message: string } {
  const told = (status: number, message: string) => {
    logger.debug({ workspaceId: workspace.id, status }, 'User told why Claude gave nothing');
    return { status, message };
  };
  const ownKey = !takesCredits(appServices().keys, workspace);
  if (ownKey && err instanceof ClaudeTooSlow) return told(503, `Claude took too long. ${whenDown} A lower effort or a lighter model, picked in Provider keys, answers sooner.`);
  if (ownKey && err instanceof ClaudeModelRefused) return told(409, 'Your Claude account does not have the model you picked. Pick another in Provider keys.');
  if (err instanceof ClaudeUnavailable) return told(503, `Claude is busy or down. ${whenDown}`);
  const badKey = err instanceof ClaudeKeyRefused || err instanceof UnreadableKey;
  if (badKey && ownKey) return told(409, 'Your Claude key does not work. Save it again in Provider keys.');
  throw err;
}
