import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { httpError } from './http-error.js';
import { captureLogs } from './testing/log-capture.js';
import { localsFor } from './testing/request-event.js';

describe('httpError', () => {
  it('throws a SvelteKit error with the status, the visitor message and the request id', () => {
    const locals = localsFor(captureLogs().logger, 'req-9');
    try {
      httpError(locals, 409, 'Already saved');
    } catch (thrown) {
      expect(isHttpError(thrown)).toBe(true);
      if (!isHttpError(thrown)) throw thrown;
      expect(thrown.status).toBe(409);
      expect(thrown.body).toStrictEqual({ status: 409, message: 'Already saved', requestId: 'req-9' });
      return;
    }
    throw new Error('expected httpError to throw');
  });
});
