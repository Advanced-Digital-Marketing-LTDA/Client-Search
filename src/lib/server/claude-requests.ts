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

/** What a workspace can do about keys it saved that cannot be read. */
export const unreadableKeys = (names: readonly string[]): string => `Your ${names.join(' and ')} ${names.length === 1 ? 'key does not work. Save it' : 'keys do not work. Save them'} again in Provider keys.`;

/** What the user can do about a search service that failed; `unspent` says what the failure did not use up on the app's keys. */
export function stoppedMessage(err: SearchStopped, workspace: OwnedWorkspace, unspent: string): string {
  const stopped = `${err.provider} could not run the search.`;
  if (takesCredits(appServices().keys, workspace)) return `${stopped} Try again in a minute. ${unspent}`;
  return err.keyRefused ? `${stopped} Check your ${err.provider} key in Provider keys, or try again in a minute.` : `${stopped} Try again in a minute.`;
}

type Told = { status: number; message: string };

/** What an owner whose workspace runs on its own Claude key can do about a failed ask, or null when it is not about their key or what they picked for it. */
function ownKeyProblem(err: unknown, whenDown: string): Told | null {
  if (err instanceof ClaudeTooSlow) return { status: 503, message: `Claude took too long. ${whenDown} A lower effort or a lighter model, picked in Provider keys, answers sooner.` };
  if (err instanceof ClaudeModelRefused) return { status: 409, message: 'Your Claude account does not have the model you picked. Pick another in Provider keys.' };
  const badKey = err instanceof ClaudeKeyRefused || err instanceof UnreadableKey;
  return badKey ? { status: 409, message: 'Your Claude key does not work. Save it again in Provider keys.' } : null;
}

/** What the user can do about a failed ask of Claude, whose error has been logged; any error they can do nothing about is thrown on. */
export function claudeProblem(logger: Logger, err: unknown, workspace: OwnedWorkspace, whenDown: string): Told {
  const own = takesCredits(appServices().keys, workspace) ? null : ownKeyProblem(err, whenDown);
  const told = own ?? (err instanceof ClaudeUnavailable ? { status: 503, message: `Claude is busy or down. ${whenDown}` } : null);
  if (told === null) throw err;
  logger.debug({ workspaceId: workspace.id, status: told.status }, 'User told why Claude gave nothing');
  return told;
}
