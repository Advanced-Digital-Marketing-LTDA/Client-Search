import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { urlFor } from '../testing/global-setup.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { coolifyAt } from './coolify.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const signal = new AbortController().signal;

describe('coolifyAt', () => {
  it('sends the token and the body, and returns the parts of the answer it was asked for', async () => {
    const logs = captureLogs('provision');
    const ask = coolifyAt({ url: standIn.origin, token: '1|secretToken' }, logs.logger, signal);
    standIn.answer('/api/v1/applications/a1', { body: { uuid: 'a1', extra: true } });
    expect(await ask('PATCH', '/applications/a1', z.object({ uuid: z.string() }), { domains: '' })).toEqual({ uuid: 'a1' });
    expect(standIn.received().at(-1)).toMatchObject({ method: 'PATCH', body: '{"domains":""}', headers: { authorization: 'Bearer 1|secretToken', accept: 'application/json', 'content-type': 'application/json' } });
    standIn.answer('/api/v1/databases', { body: [] });
    expect(await ask('GET', '/databases', z.array(z.unknown()))).toEqual([]);
    expect(standIn.received().at(-1)).toMatchObject({ method: 'GET', body: '' });
    expect(logs.lines()[0]).toMatchObject({ msg: 'Coolify call sent', provider: 'Coolify (PATCH /applications/a1)' });
    expect(logs.raw()).not.toContain('secretToken');
  });

  it('fails with the request and the status, and logs why Coolify refused', async () => {
    const logs = captureLogs('provision');
    const ask = coolifyAt({ url: standIn.origin, token: '1|t' }, logs.logger, signal);
    standIn.answer('/api/v1/projects', { status: 403, body: { message: 'Missing required permissions: read' } });
    await expect(ask('GET', '/projects', z.unknown())).rejects.toThrow(/^Coolify \(GET \/projects\) answered 403$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Coolify call refused', status: 403, body: '{"message":"Missing required permissions: read"}' });
  });

  it('hides the password of a connection that a refusal repeats', async () => {
    const logs = captureLogs('provision');
    const ask = coolifyAt({ url: standIn.origin, token: '1|t' }, logs.logger, signal);
    standIn.answer('/api/v1/applications/a2/envs/bulk', { status: 422, body: { message: 'Validation failed.', errors: { value: [urlFor('postgres://db', 'app', 'hunter2hunter2', 'x')] } } });
    await expect(ask('PATCH', '/applications/a2/envs/bulk', z.unknown(), {})).rejects.toThrow('answered 422');
    expect(logs.raw()).toContain('Validation failed.');
    expect(logs.raw()).not.toContain('hunter2');
  });

  it('never logs or repeats an answer that is not JSON, since it may hold every variable of the app', async () => {
    const logs = captureLogs('provision');
    const ask = coolifyAt({ url: standIn.origin, token: '1|t' }, logs.logger, signal);
    standIn.answer('/api/v1/applications/a1/envs', { body: 'sk_live_1 Warning: [{"key":"STRIPE_SECRET_KEY","value":"sk_live_1"}]' });
    const failure = await ask('GET', '/applications/a1/envs', z.unknown()).catch((err: unknown) => err as Error);
    expect(failure).toMatchObject({ message: 'Coolify (GET /applications/a1/envs) answered with a body that is not JSON' });
    logs.logger.fatal({ err: failure }, 'Command failed');
    expect(logs.lines().at(-2)).toMatchObject({ level: 40, msg: 'Coolify call answered with a body that is not JSON', length: 68 });
    expect(logs.raw()).not.toContain('sk_live_1');
  });

  it('names the fields of an answer that does not fit, and none of its values', async () => {
    const ask = coolifyAt({ url: standIn.origin, token: '1|t' }, captureLogs('provision').logger, signal);
    standIn.answer('/api/v1/databases', { body: [{ uuid: 5, url: urlFor('postgres://db', 'app', 'hunter2hunter2', 'x') }] });
    await expect(ask('GET', '/databases', z.array(z.object({ uuid: z.string(), name: z.string() })))).rejects.toThrow(/^Coolify \(GET \/databases\) answered with what does not fit: 0\.uuid: invalid_type; 0\.name: invalid_type$/);
  });
});
