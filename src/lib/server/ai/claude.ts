import Anthropic, { APIConnectionError, APIError } from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { ContactFree, Stripped } from './strip.js';

/** Where Claude is called. Production uses this; tests point it at a local stand-in. */
export const CLAUDE_ENDPOINT = 'https://api.anthropic.com';
/** How long one call may take before it is sent again. */
const CALL_TIMEOUT_MS = 60_000;
/** How many more times a call is sent, after growing waits, when Claude is busy or cannot be reached. */
export const CALL_RETRIES = 4;
/** How many answers that cannot be used are taken for one task before it is given up. */
export const ANSWER_TRIES = 3;

/** Claude is busy, down or cannot be reached: the same task may work later, on any key. */
export class ClaudeUnavailable extends Error {}

/** Claude takes no more calls on this key for now: the same task may work later, and works now on another key. */
export class ClaudeLimited extends ClaudeUnavailable {}

/** Claude turned the key down, or its account may not be used: no task works on it until that is put right. */
export class ClaudeKeyRefused extends Error {}

/** Claude did not do this one task: it refused it, turned the request down or gave no usable answer. Asking again would not help. */
export class ClaudeDeclined extends Error {}

/** The statuses of a key or account that cannot be used, and of a request that will never be taken. */
const KEY_REFUSED = new Set<unknown>([401, 402, 403]);
const REQUEST_REFUSED = new Set<unknown>([400, 413, 422]);

/** What a task may send Claude: every text in it has been through `forClaude`, or through `withoutContacts` where `Text` allows it. */
export type Shareable<Text extends ContactFree = Stripped> = Text | number | boolean | null | readonly Shareable<Text>[] | { readonly [field: string]: Shareable<Text> };

export interface ClaudeTask<T> {
  /** What the task is, as errors and logs name it. */
  name: string;
  model: string;
  effort: 'low' | 'medium' | 'high';
  maxTokens: number;
  instructions: string;
  /** What many calls in a row share, sent before the input so Claude can cache it. It may hold what a user wrote of their own business. */
  context: Shareable<ContactFree>;
  /** What the call is about, which others wrote. */
  input: Shareable;
  answer: z.ZodType<T>;
}

/** A client on the given key. It takes nothing from the environment, and its own log lines never hold a request's text. */
export function claudeClient(logger: Logger, endpoint: string, apiKey: string): Anthropic {
  const debug = (message: string) => logger.debug({ sdk: '@anthropic-ai/sdk' }, message);
  const warn = (message: string) => logger.warn({ sdk: '@anthropic-ai/sdk' }, message);
  return new Anthropic({
    apiKey,
    authToken: null,
    baseURL: endpoint,
    timeout: CALL_TIMEOUT_MS,
    maxRetries: CALL_RETRIES,
    // At debug the client would log each request's body.
    logLevel: 'info',
    // It tells of each failed call it sends again at info, beside every call that worked.
    logger: { error: warn, warn, info: message => (message.includes('retrying') ? warn : debug)(message), debug }
  });
}

/**
 * Asks Claude for one structured answer and checks it against the schema. Throws, after logging, a ClaudeUnavailable
 * when no call got through, which is a ClaudeLimited when the key has reached its limits, a ClaudeKeyRefused when the key cannot be used, and a ClaudeDeclined when Claude refused the
 * task, turned the request down or gave no answer that fits in `ANSWER_TRIES`. The logs name the task, status and reason, never the text sent or answered.
 */
export async function askClaude<T>(client: Anthropic, logger: Logger, signal: AbortSignal, task: ClaudeTask<T>): Promise<T> {
  const format = zodOutputFormat(task.answer);
  for (let attempt = 1; ; attempt += 1) {
    const message = await send(client, logger, signal, task, format);
    const { stop_reason: reason, usage } = message;
    logger.debug({ task: task.name, model: message.model, reason, inputTokens: usage.input_tokens, cachedTokens: usage.cache_read_input_tokens, outputTokens: usage.output_tokens }, 'Claude answered');
    if (reason === 'refusal') {
      logger.warn({ task: task.name, category: message.stop_details?.category }, 'Claude refused a task');
      throw new ClaudeDeclined(`Claude refused to do the task: ${task.name}`);
    }
    const answer = readAnswer(message, task.answer);
    if ('value' in answer) return answer.value;
    logger.warn({ task: task.name, attempt, problem: answer.problem }, 'Claude’s answer cannot be used');
    if (attempt === ANSWER_TRIES) throw new ClaudeDeclined(`Claude gave no usable answer in ${ANSWER_TRIES} tries: ${task.name}`);
  }
}

/** What of an answer is read, as the Messages API documents it. */
const messageShape = z.object({
  model: z.string(),
  content: z.array(z.looseObject({ type: z.string() })),
  stop_reason: z.string(),
  usage: z.looseObject({ input_tokens: z.number(), output_tokens: z.number() })
});

/** The answer to one call, checked to be a message at all. */
async function send<T>(client: Anthropic, logger: Logger, signal: AbortSignal, task: ClaudeTask<T>, format: ReturnType<typeof zodOutputFormat>): Promise<Anthropic.Message> {
  let message: Anthropic.Message;
  try {
    message = await client.messages.create(
      {
        model: task.model,
        max_tokens: task.maxTokens,
        output_config: { effort: task.effort, format },
        system: task.instructions,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: JSON.stringify(task.context), cache_control: { type: 'ephemeral' } },
              { type: 'text', text: JSON.stringify(task.input) }
            ]
          }
        ]
      },
      { signal }
    );
  } catch (err) {
    throw failureOf(logger, task.name, err, signal);
  }
  const shape = messageShape.safeParse(message);
  if (shape.success) return message;
  throw notAMessage(logger, task.name, problemsOf(shape.error));
}

/** The error a failed call is told as, after logging it. */
function failureOf(logger: Logger, task: string, err: unknown, signal: AbortSignal): unknown {
  // The parser's own error quotes what it could not read, so only the reason is kept.
  if (err instanceof SyntaxError) return notAMessage(logger, task, 'not JSON');
  if (signal.aborted) {
    logger.warn({ task, err }, 'Claude call stopped');
    return err;
  }
  if (!(err instanceof APIError)) {
    logger.error({ task, err }, 'Claude call broke');
    return err;
  }
  const { status, type, requestID } = err;
  logger.warn({ task, status, type, requestId: requestID, err }, 'Claude call failed');
  if (err instanceof APIConnectionError) return new ClaudeUnavailable('Claude could not be reached', { cause: err });
  const said = `Claude answered ${status}`;
  if (KEY_REFUSED.has(status)) return new ClaudeKeyRefused(said, { cause: err });
  if (status === 429) return new ClaudeLimited(said, { cause: err });
  if (REQUEST_REFUSED.has(status)) {
    // Claude read the request and would not take it, which is a fault in what the app sent.
    logger.error({ task, status, type, requestId: requestID }, 'Claude turned a request down');
    return new ClaudeDeclined(said, { cause: err });
  }
  return new ClaudeUnavailable(said, { cause: err });
}

/** What answered is not Claude, such as a proxy's error page. */
function notAMessage(logger: Logger, task: string, problem: string): ClaudeUnavailable {
  logger.warn({ task, problem }, 'Claude’s answer is not a message');
  return new ClaudeUnavailable(`Claude’s answer is not a message: ${problem}`);
}

/** The fields that do not fit and how, never their values. */
const problemsOf = (error: z.ZodError) => error.issues.map(issue => `${issue.path.join('.')} ${issue.code}`).join(', ');

/** The answer in the message, or what is wrong with it: the fields that do not fit, never their values. */
function readAnswer<T>(message: Anthropic.Message, schema: z.ZodType<T>): { value: T } | { problem: string } {
  if (message.stop_reason !== 'end_turn') return { problem: `stopped at ${message.stop_reason}` };
  const text = message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { problem: 'not JSON' };
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? { value: parsed.data } : { problem: `does not fit: ${problemsOf(parsed.error)}` };
}
