import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';
import { ClaudeKeyRefused, ClaudeUnavailable } from './ai/claude.js';
import { appServices } from './app.js';
import { ASSISTANT_TIMEOUT_MS, type AssistantContext } from './assistant.js';
import { webDatabase } from './db/web.js';
import { UnreadableKey } from './providers/keys.js';
import { takesCredits } from './search-builder.js';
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

/** What the user can do about a failed ask of Claude, whose error has been logged; any error they can do nothing about is thrown on. */
export function claudeProblem(logger: Logger, err: unknown, workspace: OwnedWorkspace, whenDown: string): { status: number; message: string } {
  const told = (status: number, message: string) => {
    logger.debug({ workspaceId: workspace.id, status }, 'User told why Claude gave nothing');
    return { status, message };
  };
  if (err instanceof ClaudeUnavailable) return told(503, `Claude is busy or down. ${whenDown}`);
  const badKey = err instanceof ClaudeKeyRefused || err instanceof UnreadableKey;
  if (badKey && !takesCredits(appServices().keys, workspace)) return told(409, 'Your Claude key does not work. Save it again in Provider keys.');
  throw err;
}
