import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { AnswerUnusable, CallRefused, CallUnanswered, Unsearchable } from './http.js';
import { readWords, WordsStopped, type PageKind } from './words.js';

/** Reads one page a word: the word itself, or its error. */
const read = (words: readonly (string | Error)[]) => {
  const kind: PageKind<string | Error, string, number> = {
    name: 'Test search',
    first: 0,
    read: async (_, ask) => {
      if (ask instanceof Error) throw ask;
      return { results: [ask], next: null };
    }
  };
  return readWords({ logger: captureLogs().logger, endpoint: 'https://provider.example', apiKey: 'k', signal: new AbortController().signal, timeoutMs: 1_000, retryWaitMs: 1, readingMs: 10_000 }, kind, words);
};

describe('readWords', () => {
  it('goes on without the words whose calls or answers failed', async () => {
    const failures = [new CallUnanswered('no answer'), new CallRefused('Google', 429), new CallRefused('Google', 503), new AnswerUnusable('not JSON'), new Unsearchable('unknown place')];
    await fc.assert(
      fc.asyncProperty(fc.array(fc.oneof(fc.constantFrom(...failures), fc.constantFrom('silk', 'print')), { maxLength: 6 }), async words => {
        const good = words.filter(word => typeof word === 'string');
        const found = await read([...words, 'last']);
        expect(found).toEqual({ results: [...good, 'last'], calls: good.length + 1, used: good.length + 1, unread: words.length - good.length });
      }),
      { numRuns: 30 }
    );
  });

  it('fails, rather than give a part of the search, when the code that reads a word breaks', async () => {
    const broken = new TypeError('x is not a function');
    const failed = await read(['silk', broken]).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(WordsStopped);
    expect(failed).toMatchObject({ message: 'x is not a function', cause: broken, keyRefused: false });
  });
});
