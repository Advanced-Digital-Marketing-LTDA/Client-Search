import Anthropic, { APIConnectionError, APIConnectionTimeoutError, APIError } from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Effort, ModelChoice } from './models.js';
import type { ContactFree, Stripped } from './strip.js';

/** Where Claude is called. Production uses this; tests point it at a local stand-in. */
export const CLAUDE_ENDPOINT = 'https://api.anthropic.com';
/** How long one call may take before it is sent again. */
const CALL_TIMEOUT_MS = 60_000;
/** How many more times a call at low effort is sent, after growing waits, when Claude is busy or cannot be reached. */
export const CALL_RETRIES = 4;
/** How many answers that cannot be used are taken for one task before it is given up. */
export const ANSWER_TRIES = 3;

/** Claude is busy, down or cannot be reached: the same task may work later, on any key. */
export class ClaudeUnavailable extends Error {}

/** Claude takes no more calls on this key for now: the same task may work later, and works now on another key. */
export class ClaudeLimited extends ClaudeUnavailable {}

/** Claude turned the key down, or its account may not be used: no task works on it until that is put right. */
export class ClaudeKeyRefused extends Error {}

/** Claude took longer than a call may, so a lighter model or effort may work where this one does not. */
export class ClaudeTooSlow extends ClaudeUnavailable {}

/** The key's account has no such model: no task works on it with this model. */
export class ClaudeModelRefused extends Error {}

/** Claude did not do this one task: it refused it, turned the request down or gave no usable answer. Asking again would not help. */
export class ClaudeDeclined extends Error {}

/** Claude would not do this one task. */
export class ClaudeRefused extends ClaudeDeclined {}

/** Claude answered this task, but never in a way that can be used. */
export class ClaudeUnusable extends ClaudeDeclined {}

/** The statuses of a key or account that cannot be used, and of a request that will never be taken. */
const KEY_REFUSED = new Set<unknown>([401, 402, 403]);
const REQUEST_REFUSED = new Set<unknown>([400, 413, 422]);

/** What each effort allows a call: the tokens to think with on top of the task's own, and how many more times it is sent. Slower calls are sent again less, so one post never takes a job's whole lease. */
const ALLOWED: Record<Effort, { thinking: number; retries: number }> = { low: { thinking: 2_000, retries: CALL_RETRIES }, medium: { thinking: 6_000, retries: 2 }, high: { thinking: 12_000, retries: 2 } };

/** What a call asked and of which model, as its log lines tell it. */
interface Asked extends ModelChoice {
  task: string;
}

/** Claude on one key, with the model to ask and how hard it thinks. */
export interface Claude extends ModelChoice {
  client: Anthropic;
}

/** What a task may send Claude: every text in it has been through `forClaude`, or through `withoutContacts` where `Text` allows it. */
export type Shareable<Text extends ContactFree = Stripped> = Text | number | boolean | null | readonly Shareable<Text>[] | { readonly [field: string]: Shareable<Text> };

export interface ClaudeTask<T> {
  /** What the task is, as errors and logs name it. */
  name: string;
  /** The most tokens the answer may take, next to what its effort allows for thinking. */
  maxTokens: number;
  instructions: string;
  /** What many calls in a row share, sent before the input so Claude can cache it. It may hold what a user wrote of their own business. */
  context: Shareable<ContactFree>;
  /** What the call is about, which others wrote. */
  input: Shareable;
  /** JPEG files the call is about, sent before the input. */
  pictures?: readonly Buffer[];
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
 * when no call got through, which is a ClaudeLimited when the key has reached its limits, a ClaudeKeyRefused when the key cannot be used, and a ClaudeDeclined when Claude turned the
 * request down, which is a ClaudeRefused when it would not do the task and a ClaudeUnusable when it gave no answer that fits in `ANSWER_TRIES`. The logs name the task, status and reason, never the text sent or answered.
 */
export async function askClaude<T>(claude: Claude, logger: Logger, signal: AbortSignal, task: ClaudeTask<T>): Promise<T> {
  const format = zodOutputFormat(task.answer);
  const asked: Asked = { task: task.name, model: claude.model, effort: claude.effort };
  for (let attempt = 1; ; attempt += 1) {
    const message = await send(claude, logger, signal, task, format);
    const { stop_reason: reason, usage } = message;
    logger.debug({ ...asked, reason, inputTokens: usage.input_tokens, cachedTokens: usage.cache_read_input_tokens, outputTokens: usage.output_tokens }, 'Claude answered');
    if (reason === 'refusal') {
      logger.warn({ ...asked, category: message.stop_details?.category }, 'Claude refused a task');
      throw new ClaudeRefused(`Claude refused to do the task: ${task.name}`);
    }
    const answer = readAnswer(message, task.answer);
    if ('value' in answer) return answer.value;
    logger.warn({ ...asked, attempt, problem: answer.problem }, 'Claude’s answer cannot be used');
    if (attempt === ANSWER_TRIES) throw new ClaudeUnusable(`Claude gave no usable answer in ${ANSWER_TRIES} tries: ${task.name}`);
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
async function send<T>({ client, model, effort }: Claude, logger: Logger, signal: AbortSignal, task: ClaudeTask<T>, format: ReturnType<typeof zodOutputFormat>): Promise<Anthropic.Message> {
  const asked: Asked = { task: task.name, model, effort };
  let message: Anthropic.Message;
  try {
    message = await client.messages.create(
      {
        model,
        max_tokens: task.maxTokens + ALLOWED[effort].thinking,
        output_config: { effort, format },
        system: task.instructions,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: JSON.stringify(task.context), cache_control: { type: 'ephemeral' } },
              ...(task.pictures ?? []).map(picture => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: picture.toString('base64') } })),
              { type: 'text', text: JSON.stringify(task.input) }
            ]
          }
        ]
      },
      { signal, maxRetries: ALLOWED[effort].retries }
    );
  } catch (err) {
    throw failureOf(logger, asked, err, signal);
  }
  const shape = messageShape.safeParse(message);
  if (shape.success) return message;
  throw notAMessage(logger, asked, problemsOf(shape.error));
}

/** The error a failed call is told as, after logging it. */
function failureOf(logger: Logger, asked: Asked, err: unknown, signal: AbortSignal): unknown {
  // The parser's own error quotes what it could not read, so only the reason is kept.
  if (err instanceof SyntaxError) return notAMessage(logger, asked, 'not JSON');
  if (signal.aborted) {
    logger.warn({ ...asked, err }, 'Claude call stopped');
    return err;
  }
  if (!(err instanceof APIError)) {
    logger.error({ ...asked, err }, 'Claude call broke');
    return err;
  }
  const { status, type, requestID } = err;
  logger.warn({ ...asked, status, type, requestId: requestID, err }, 'Claude call failed');
  if (REQUEST_REFUSED.has(status)) logger.error({ ...asked, status, type, requestId: requestID }, 'Claude turned a request down');
  return kindOf(err, asked);
}

/** What a failure the API client reports means for the task. */
function kindOf(err: APIError, { model }: Asked): Error {
  if (err instanceof APIConnectionTimeoutError) return new ClaudeTooSlow('Claude took too long to answer', { cause: err });
  if (err instanceof APIConnectionError) return new ClaudeUnavailable('Claude could not be reached', { cause: err });
  const { status, type } = err;
  const said = `Claude answered ${status}`;
  // A 404 of another type is not Claude's own, such as a proxy's.
  if (type === 'not_found_error') return new ClaudeModelRefused(`${said}: the key’s account has no ${model}`, { cause: err });
  if (KEY_REFUSED.has(status)) return new ClaudeKeyRefused(said, { cause: err });
  if (status === 429) return new ClaudeLimited(said, { cause: err });
  // Claude read the request and would not take it, so asking again would not help.
  return REQUEST_REFUSED.has(status) ? new ClaudeDeclined(said, { cause: err }) : new ClaudeUnavailable(said, { cause: err });
}

/** What answered is not Claude, such as a proxy's error page. */
function notAMessage(logger: Logger, asked: Asked, problem: string): ClaudeUnavailable {
  logger.warn({ ...asked, problem }, 'Claude’s answer is not a message');
  return new ClaudeUnavailable(`Claude’s answer is not a message: ${problem}`);
}

/** The fields that do not fit and how, never their values. */
export const problemsOf = (error: z.ZodError) => error.issues.map(issue => `${issue.path.join('.')} ${issue.code}`).join(', ');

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
