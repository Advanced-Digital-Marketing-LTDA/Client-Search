import type { Logger } from 'pino';
import { z } from 'zod';
import { askClaude, ClaudeDeclined, ClaudeModelRefused, type Claude } from './claude.js';

const answer = z.object({ ready: z.boolean() });

/** Whether a model answers one short call at an effort on a key: an account may not have every model. False, logged, when Claude turns the model or the call down, as it does with a 400 for a model the account's data retention rules out; throws as `askClaude` does otherwise. */
export async function takesModel(claude: Claude, logger: Logger, signal: AbortSignal): Promise<boolean> {
  try {
    await askClaude(claude, logger, signal, { name: 'try a model', maxTokens: 500, instructions: 'Answer that you are ready.', context: null, input: null, answer });
    return true;
  } catch (err) {
    if (!(err instanceof ClaudeDeclined || err instanceof ClaudeModelRefused)) throw err;
    logger.warn({ model: claude.model, effort: claude.effort, err }, 'Model not taken on a key');
    return false;
  }
}
