import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isSubreddit, subredditIn, subredditPath } from './subreddits.js';

const name = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_]{1,20}$/).filter(each => !/^u_/i.test(each));

describe('subredditIn', () => {
  it('reads a name however it is written, in lower case, and again from what it gives', async () => {
    const written = fc.constantFrom('', 'r/', '/r/', 'R/', 'reddit.com/r/', 'https://www.reddit.com/r/', 'https://old.reddit.com/r/', 'http://new.reddit.com/r/');
    await fc.assert(
      fc.property(name, written, fc.constantFrom('', '/'), fc.constantFrom('', ' '), (each, before, after, space) => {
        const read = subredditIn(`${space}${before}${each}${after}${space}`);
        expect(read).toBe(each.toLowerCase());
        expect(isSubreddit(read!)).toBe(true);
        expect(subredditIn(subredditPath(read!))).toBe(read);
      })
    );
  });

  it.each(['', 'a', 'local seo', 'local-seo', 'r/', 'r/u_someone', '__', 'r/_seo', 'a'.repeat(22), 'https://www.reddit.com/user/someone', 'https://example.com/r/localseo', 'https://www.reddit.com/r/localseo/comments/1', 'localseo/../seo', 'localseo?x=1'])('reads none in %j', text => {
    expect(subredditIn(text)).toBeNull();
  });
});
