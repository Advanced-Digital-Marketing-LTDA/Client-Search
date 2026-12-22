import type { Logger } from 'pino';
import { z } from 'zod';
import { whyUnread } from '../unread.js';

/** Where Telegram takes the requests of bots. */
export const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_TIMEOUT_MS = 15_000;

export interface Bot {
  /** Where its requests go: Telegram, or a stand-in for it in tests. */
  endpoint: string;
  token: string;
}

/** Telegram did not do what a bot asked. Its own words are only in `description`, never in the message. */
export class TelegramRefused extends Error {
  readonly status: number | undefined;
  readonly description: string | undefined;

  constructor(
    message: string,
    /** Whether Telegram may have done it all the same: it said nothing, or nothing that can be read. */
    readonly mayHaveArrived: boolean,
    { status, description, cause }: { status?: number; description?: string; cause?: unknown } = {}
  ) {
    super(message, { cause });
    this.name = 'TelegramRefused';
    this.status = status;
    this.description = description;
  }
}

/** A bot token as @BotFather gives it. Its characters also keep it within its part of the address. */
const TOKEN = /^\d+:[\w-]+$/;
/** Whether what broke a request did so before it was connected, so none of it left. A name with several addresses fails with an error for each. */
function neverConnected(cause: unknown): boolean {
  if (cause instanceof AggregateError) return cause.errors.every(neverConnected);
  const { code, syscall } = (cause ?? {}) as { code?: unknown; syscall?: unknown };
  return syscall === 'connect' || syscall === 'getaddrinfo' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

const refusal = z.object({ ok: z.literal(false), description: z.string() });

/** What Telegram answered, as JSON. */
async function bodyOf(logger: Logger, method: string, response: Response): Promise<unknown> {
  const { status } = response;
  try {
    return JSON.parse(await response.text());
  } catch (error) {
    // The parser's own error quotes the answer, which may hold what people wrote to the bot.
    const err = error instanceof SyntaxError ? new Error('not JSON') : error;
    logger.warn({ method, status, err }, 'Telegram’s answer could not be read');
    throw new TelegramRefused(`Telegram’s answer ${status} could not be read`, true, { status, cause: err });
  }
}

/** The result in Telegram's answer. Throws, after logging, when it is a refusal or does not fit. */
async function resultOf<Result extends z.ZodType>(logger: Logger, method: string, response: Response, result: Result): Promise<z.infer<Result>> {
  const { ok, status } = response;
  const body = await bodyOf(logger, method, response);
  if (!ok) {
    const refused = refusal.safeParse(body);
    const description = refused.data?.description;
    logger.warn({ method, status, description }, 'Telegram refused a request');
    throw new TelegramRefused(`Telegram answered ${status}`, !refused.success || status >= 500, { status, description });
  }
  try {
    const answer = result.parse(z.object({ ok: z.literal(true), result: z.unknown() }).parse(body).result);
    logger.debug({ method, status }, 'Telegram request answered');
    return answer;
  } catch (err) {
    logger.warn({ method, status, reason: whyUnread(err) }, 'Telegram’s answer does not fit');
    throw new TelegramRefused('Telegram’s answer does not fit', true, { status, cause: err });
  }
}

/**
 * Sends one request of a bot and returns its result. The address holds the bot's token, so it is never logged. Throws a
 * TelegramRefused, after logging, when Telegram cannot be reached, refuses it or answers what does not fit `result`.
 */
export async function callBot<Result extends z.ZodType>(logger: Logger, { endpoint, token }: Bot, method: string, parameters: Record<string, unknown>, result: Result): Promise<z.infer<Result>> {
  if (!TOKEN.test(token)) {
    logger.warn({ method }, 'Telegram bot token is not one');
    throw new TelegramRefused('The Telegram bot token is not one', false, { status: 401 });
  }
  logger.debug({ method }, 'Telegram request sent');
  let response: Response;
  try {
    response = await fetch(new URL(`/bot${token}/${method}`, endpoint), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(parameters), redirect: 'manual', signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS) });
  } catch (err) {
    logger.warn({ method, err }, 'Telegram could not be reached');
    throw new TelegramRefused('Telegram could not be reached', !(err instanceof Error && neverConnected(err.cause)), { cause: err });
  }
  return resultOf(logger, method, response, result);
}
