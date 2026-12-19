import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { captureLogs } from '../testing/log-capture.js';
import { localsFor } from '../testing/request-event.js';
import { linkToken, readJson, signedIn, waitingForSecondFactor } from './requests.js';

const schema = z.object({ name: z.string().min(1) });

function post(body: string) {
  const logs = captureLogs();
  return { logs, event: { request: new Request('https://app.clientsearch.example/api/x', { method: 'POST', body }), locals: localsFor(logs.logger) } };
}

async function refusal(run: Promise<unknown>) {
  try {
    await run;
  } catch (thrown) {
    if (isHttpError(thrown)) return { status: thrown.status, message: thrown.body.message };
    throw thrown;
  }
  throw new Error('expected a refusal');
}

describe('readJson', () => {
  it('returns a body that fits the schema', async () => {
    expect(await readJson(post('{"name":"Laptop","extra":1}').event, schema)).toEqual({ name: 'Laptop' });
  });

  it('refuses malformed JSON and logs the parse error', async () => {
    const { event, logs } = post('{nope');
    expect(await refusal(readJson(event, schema))).toEqual({ status: 400, message: 'The request body must be JSON.' });
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Request body is not JSON', err: { type: 'SyntaxError' } }]);
  });

  it('refuses the wrong shape and logs each problem with its path, never the values', async () => {
    const { event, logs } = post('{"name":"","secret":"hunter2"}');
    expect(await refusal(readJson(event, schema))).toEqual({ status: 400, message: 'The request body has the wrong shape.' });
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 40, msg: 'Request body has the wrong shape', issues: [{ path: ['name'], message: expect.stringContaining('>=1') }] })]);
    expect(logs.raw()).not.toContain('hunter2');
  });
});

describe('linkToken', () => {
  it('reads the token from the link, or gives an empty one', () => {
    expect(linkToken(new URL('https://app.clientsearch.example/signin/link?token=abc'))).toEqual({ token: 'abc' });
    expect(linkToken(new URL('https://app.clientsearch.example/signin/link'))).toEqual({ token: '' });
  });
});

describe('signedIn', () => {
  it('returns the session and user the hook found, and fails loudly when the hook did not run', () => {
    const locals = localsFor(captureLogs().logger);
    expect(() => signedIn({ locals })).toThrow('A guarded route ran without a session; the auth hook did not run');
    expect(() => signedIn({ locals: { ...locals, session: { id: 's' } as never } })).toThrow('the auth hook did not run');
    expect(() => signedIn({ locals: { ...locals, user: { id: 'u' } as never } })).toThrow('the auth hook did not run');
    expect(signedIn({ locals: { ...locals, session: { id: 's', stage: 'signed_in' } as never, user: { id: 'u' } as never } })).toEqual({ session: { id: 's', stage: 'signed_in' }, user: { id: 'u' } });
  });

  it('refuses a session that is still waiting for its second factor, or the reverse for the second-factor step', () => {
    const locals = localsFor(captureLogs().logger);
    const at = (stage: string) => ({ locals: { ...locals, session: { id: 's', stage } as never, user: { id: 'u' } as never } });
    expect(() => signedIn(at('second_factor'))).toThrow('A signed_in route ran for a second_factor session; the auth hook did not guard it');
    expect(waitingForSecondFactor(at('second_factor'))).toEqual({ session: { id: 's', stage: 'second_factor' }, user: { id: 'u' } });
    expect(() => waitingForSecondFactor(at('signed_in'))).toThrow('A second_factor route ran for a signed_in session; the auth hook did not guard it');
    expect(() => waitingForSecondFactor({ locals })).toThrow('A guarded route ran without a session; the auth hook did not run');
  });
});
