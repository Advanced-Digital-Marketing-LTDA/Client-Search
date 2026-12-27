import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { ANSWER_TRIES, askClaude, CALL_RETRIES, claudeClient, ClaudeDeclined, ClaudeKeyRefused, ClaudeLimited, ClaudeModelRefused, ClaudeRefused, ClaudeTooSlow, ClaudeUnavailable, type ClaudeTask } from './claude.js';
import type { ModelChoice } from './models.js';
import { forClaude, withoutContacts } from './strip.js';

// @ts-expect-error A post's text must have the names of people taken out too, not only its contact details.
({ input: { title: withoutContacts('Ana Souza needs a pool') } }) satisfies Pick<ClaudeTask<unknown>, 'input'>;

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const answer = z.object({ mood: z.enum(['good', 'bad']), points: z.int().min(0).max(10) });
const task: ClaudeTask<z.infer<typeof answer>> = {
  name: 'mood reading',
  maxTokens: 500,
  instructions: 'Read the mood.',
  context: { shop: forClaude('Pools') },
  input: { post: forClaude('A secret post by joe@x.com') },
  answer
};
/** The client waits between tries as the answer's own header says, so tests need not. */
const busy = (status: number, type = 'overloaded_error') => ({ status, headers: { 'retry-after-ms': '1' }, body: { type: 'error', error: { type, message: 'Overloaded' } } });

function ask(signal = new AbortController().signal, endpoint = standIn.origin, key = 'sk-ant-1', choice: ModelChoice = { model: 'claude-haiku-5-5', effort: 'low' }) {
  const logs = captureLogs();
  const before = standIn.received().length;
  return { logs, sent: () => standIn.received().slice(before), done: askClaude({ client: claudeClient(logs.logger, endpoint, key), ...choice }, logs.logger, signal, task) };
}

describe('askClaude', () => {
  it('sends the task on the given key, asking for the schema, and returns the checked answer', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 7 }));
    const { done, sent, logs } = ask();
    expect(await done).toEqual({ mood: 'good', points: 7 });
    const [request] = sent();
    expect(request).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer sk-ant-1' } });
    const asked = claudeRequest(request!);
    expect(asked).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 2_500,
      system: 'Read the mood.',
      context: { shop: 'Pools' },
      input: { post: 'A secret post by [email]' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', required: ['mood', 'points'], additionalProperties: false, properties: { mood: { enum: ['good', 'bad'] }, points: { type: 'integer' } } } } }
    });
    expect(asked.messages[0]!.content.map(block => block.cache_control)).toEqual([{ type: 'ephemeral' }, undefined]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Claude answered', task: 'mood reading', reason: 'end_turn', inputTokens: 900, outputTokens: 80 }));
  });

  it('asks the chosen model at the chosen effort, with more room to think at a higher one', async () => {
    const room = async (choice: ModelChoice) => {
      standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 7 }));
      const { done, sent } = ask(undefined, undefined, undefined, choice);
      await done;
      const { model, output_config, max_tokens } = claudeRequest(sent()[0]!);
      expect({ model, effort: output_config.effort }).toEqual(choice);
      return max_tokens;
    };
    expect([await room({ model: 'claude-opus-5-6', effort: 'low' }), await room({ model: 'claude-sonnet-5-6', effort: 'medium' }), await room({ model: 'claude-fable-5-2', effort: 'high' })]).toEqual([2_500, 6_500, 12_500]);
  });

  it('sends a call again when Claude is busy, and logs each time without the text sent', async () => {
    for (let n = 0; n < CALL_RETRIES; n += 1) standIn.answer(MESSAGES_PATH, busy(n % 2 === 0 ? 529 : 429));
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'bad', points: 0 }));
    const { done, sent, logs } = ask();
    expect(await done).toEqual({ mood: 'bad', points: 0 });
    expect(sent()).toHaveLength(CALL_RETRIES + 1);
    expect(logs.lines().filter(line => line.sdk === '@anthropic-ai/sdk' && /retrying/.test(String(line.msg))).map(line => line.level)).toEqual(Array(CALL_RETRIES).fill(40));
    expect(logs.raw()).not.toMatch(/secret post|sk-ant-1/);
  });

  it.each([
    [429, 'rate_limit_error', ClaudeLimited],
    [500, 'api_error', ClaudeUnavailable],
    [529, 'overloaded_error', ClaudeUnavailable]
  ])('fails as unavailable, or limited on this key, logged with the status, when every call is answered %i', async (status, type, failure) => {
    for (let n = 0; n <= CALL_RETRIES; n += 1) standIn.answer(MESSAGES_PATH, busy(status, type));
    const { done, logs } = ask();
    await expect(done).rejects.toMatchObject({ constructor: failure, message: `Claude answered ${status}`, cause: expect.anything() });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude call failed', task: 'mood reading', status, type, err: expect.anything() }));
  });

  it.each([
    [401, ClaudeKeyRefused],
    [402, ClaudeKeyRefused],
    [403, ClaudeKeyRefused],
    [400, ClaudeDeclined],
    [413, ClaudeDeclined],
    [422, ClaudeDeclined]
  ])('tells apart, at once, a key or a request Claude turns down with %i', async (status, kind) => {
    standIn.answer(MESSAGES_PATH, busy(status, 'some_error'));
    const { done, sent, logs } = ask();
    await expect(done).rejects.toMatchObject({ constructor: kind, message: `Claude answered ${status}` });
    expect(sent()).toHaveLength(1);
    expect(logs.lines().filter(line => line.msg === 'Claude turned a request down')).toEqual(kind === ClaudeDeclined ? [expect.objectContaining({ level: 50, task: 'mood reading', status })] : []);
  });

  it('does not blame the model for a 404 that is not Claude’s own', async () => {
    standIn.answer(MESSAGES_PATH, busy(404, 'some_error'));
    await expect(ask().done).rejects.toMatchObject({ constructor: ClaudeUnavailable });
  });

  it('names the model a key’s account does not have, at once', async () => {
    standIn.answer(MESSAGES_PATH, busy(404, 'not_found_error'));
    const { done, sent, logs } = ask(undefined, undefined, undefined, { model: 'claude-fable-5-2', effort: 'high' });
    await expect(done).rejects.toMatchObject({ constructor: ClaudeModelRefused, message: expect.stringContaining('claude-fable-5-2') });
    expect(sent()).toHaveLength(1);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude call failed', status: 404, model: 'claude-fable-5-2', effort: 'high' }));
  });

  it('sends a call at a higher effort again fewer times', async () => {
    for (let n = 0; n < 3; n += 1) standIn.answer(MESSAGES_PATH, busy(529));
    const { done, sent } = ask(undefined, undefined, undefined, { model: 'claude-haiku-5-5', effort: 'high' });
    await expect(done).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(sent()).toHaveLength(3);
  });

  it('tells a slow answer from Claude being down', async () => {
    const { logger } = captureLogs();
    standIn.answer(MESSAGES_PATH, { ...claudeAnswer({ mood: 'good', points: 1 }), delayMs: 2_000 });
    const client = claudeClient(logger, standIn.origin, 'sk-ant-1').withOptions({ timeout: 50 });
    for (let n = 0; n < 2; n += 1) standIn.answer(MESSAGES_PATH, { ...claudeAnswer({ mood: 'good', points: 1 }), delayMs: 2_000 });
    await expect(askClaude({ client, model: 'claude-haiku-5-5', effort: 'medium' }, logger, new AbortController().signal, task)).rejects.toMatchObject({ constructor: ClaudeTooSlow });
  });

  it('fails as unavailable, logged, when what answers is not Claude', async () => {
    for (const body of ['<html>Bad gateway</html>', { ...claudeAnswer({ mood: 'good', points: 1 }).body as object, usage: undefined }]) {
      standIn.answer(MESSAGES_PATH, { body });
      const { done, logs } = ask();
      await expect(done).rejects.toMatchObject({ constructor: ClaudeUnavailable, message: expect.stringMatching(/^Claude’s answer is not a message: /) });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude’s answer is not a message', task: 'mood reading', problem: expect.stringMatching(/^not JSON$|^usage invalid_type$/) }));
    }
  });

  it('fails as unavailable when Claude cannot be reached', async () => {
    await expect(ask(undefined, 'http://127.0.0.1:1').done).rejects.toMatchObject({ constructor: ClaudeUnavailable, message: 'Claude could not be reached' });
  }, 30_000);

  it('asks again for an answer that does not fit, then gives the task up', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 11 }));
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 1 }));
    const second = ask();
    expect(await second.done).toEqual({ mood: 'good', points: 1 });
    expect(second.logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude’s answer cannot be used', attempt: 1, problem: 'does not fit: points too_big' }));

    // Cut off, not JSON, and an answer Claude itself says never fitted.
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 1 }, { stop_reason: 'max_tokens' }));
    standIn.answer(MESSAGES_PATH, claudeAnswer('{"mood":'));
    standIn.answer(MESSAGES_PATH, claudeAnswer({ mood: 'good', points: 1 }, { stop_reason: 'schema_enforcement_failed' }));
    const spent = ask();
    await expect(spent.done).rejects.toThrow(new ClaudeDeclined('Claude gave no usable answer in 3 tries: mood reading'));
    expect(spent.sent()).toHaveLength(ANSWER_TRIES);
    expect(spent.logs.lines().filter(line => line.level === 40).map(line => line.problem)).toEqual(['stopped at max_tokens', 'not JSON', 'stopped at schema_enforcement_failed']);
  });

  it('gives up at once a task Claude refuses', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } }));
    const { done, sent, logs } = ask();
    await expect(done).rejects.toThrow(new ClaudeRefused('Claude refused to do the task: mood reading'));
    expect(sent()).toHaveLength(1);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude refused a task', category: 'cyber' }));
  });

  it('stops when told to, without calling Claude unavailable', async () => {
    standIn.answer(MESSAGES_PATH, { ...claudeAnswer({ mood: 'good', points: 1 }), delayMs: 5_000 });
    const stop = new AbortController();
    const { done, sent, logs } = ask(stop.signal);
    await expect.poll(sent).toHaveLength(1);
    stop.abort();
    const failure = await done.catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ClaudeUnavailable);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Claude call stopped' }));
  });

  it('logs a call that broke before it was sent as an error, not as one that was stopped', async () => {
    const { done, sent, logs } = ask(undefined, undefined, 'sk-ant-\u2603');
    await expect(done).rejects.toThrow(TypeError);
    expect(sent()).toEqual([]);
    const lines = logs.lines().filter(line => Number(line.level) >= 40);
    expect(lines).toEqual([expect.objectContaining({ level: 50, msg: 'Claude call broke', task: 'mood reading' })]);
  });
});
