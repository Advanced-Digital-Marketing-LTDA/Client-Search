import { describe, expect, it } from 'vitest';
import { passkeyErrorMessage, readJsonAnswer } from './passkey-answers.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

describe('readJsonAnswer', () => {
  it('returns the JSON of a good answer', async () => {
    expect(await readJsonAnswer(json(200, { location: '/app' }))).toEqual({ location: '/app' });
  });

  it("throws the server's message for a refused answer, or its status when it gives none", async () => {
    await expect(readJsonAnswer(json(403, { message: 'Turn on two-factor sign-in first.' }))).rejects.toThrow(new Error('Turn on two-factor sign-in first.'));
    await expect(readJsonAnswer(json(500, {}))).rejects.toThrow(new Error('The server answered 500'));
  });

  it('throws for an answer that is not JSON, even a good one', async () => {
    await expect(readJsonAnswer(new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }))).rejects.toThrow(new Error('The server answered 200 without JSON. Reload the page and try again.'));
    await expect(readJsonAnswer(new Response('{}', { status: 200, headers: { 'content-type': 'application/jsonx' } }))).rejects.toThrow(new Error('The server answered 200 without JSON. Reload the page and try again.'));
    await expect(readJsonAnswer(new Response(null, { status: 502 }))).rejects.toThrow(new Error('The server answered 502 without JSON. Reload the page and try again.'));
  });
});

describe('passkeyErrorMessage', () => {
  it('explains a closed or timed-out prompt', () => {
    const closed = new Error('The operation either timed out or was not allowed.');
    closed.name = 'NotAllowedError';
    expect(passkeyErrorMessage(closed)).toBe('The passkey prompt was closed or timed out. Try again.');
  });

  it("shows any other error's message, and anything else as text", () => {
    const refused = new Error('This passkey is not registered.');
    refused.name = 'InvalidStateError';
    expect(passkeyErrorMessage(refused)).toBe('This passkey is not registered.');
    expect(passkeyErrorMessage(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
    expect(passkeyErrorMessage('a plain string')).toBe('a plain string');
    expect(passkeyErrorMessage(42)).toBe('42');
  });
});
