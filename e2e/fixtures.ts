import { randomBytes } from 'node:crypto';
import { expect, test as base } from '@playwright/test';

type Options = {
  /** Response statuses a test expects, such as 404 on a missing page; any other status of 500 or more fails it. */
  allowedStatuses: number[];
  /** Text of an error a test causes on purpose; any other page or console error fails it. */
  causedError: string | undefined;
};

/** Fails any test whose page throws, logs a console error, loses a request or gets an unexpected error response. */
export const test = base.extend<Options & { browserProblems: string[] }>({
  allowedStatuses: [[], { option: true }],
  causedError: [undefined, { option: true }],
  // Each test comes from its own address, as the app reads it from X-Forwarded-For (ADDRESS_HEADER), so one test's
  // requests never use up another's rate limits.
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use) => {
    await use({ ...extraHTTPHeaders, 'x-forwarded-for': `2001:db8::${randomBytes(6).toString('hex').match(/.{4}/g)!.join(':')}` });
  },
  browserProblems: [
    async ({ page, allowedStatuses, causedError }, use) => {
      const problems: string[] = [];
      const isCaused = (text: string) => causedError !== undefined && text.includes(causedError);
      page.on('pageerror', error => {
        if (!isCaused(error.message)) problems.push(`page error: ${error.stack ?? error.message}`);
      });
      page.on('console', message => {
        if (message.type() !== 'error' || isCaused(message.text())) return;
        const status = /status of (\d{3})/.exec(message.text())?.[1];
        if (status && allowedStatuses.includes(Number(status))) return;
        problems.push(`console error: ${message.text()} at ${message.location().url}`);
      });
      page.on('requestfailed', request => {
        // The browser drops a GET it started on its own, such as the icon or a page preloaded when the pointer rests on a
        // link, once the test moves to the next page. That is the browser giving up, not the app failing; a page or icon
        // that is missing or broken still fails through the response check below.
        if (request.method() === 'GET' && request.failure()?.errorText === 'net::ERR_ABORTED') return;
        problems.push(`request failed: ${request.method()} ${request.url()} ${request.failure()?.errorText}`);
      });
      page.on('response', response => {
        if (response.status() >= 400 && !allowedStatuses.includes(response.status())) {
          // An unexpected 429 most likely means the app ignores X-Forwarded-For, so every test shares one address.
          const hint = response.status() === 429 ? ' (is the app running with ADDRESS_HEADER=X-Forwarded-For and XFF_DEPTH=1?)' : '';
          problems.push(`response ${response.status()}: ${response.request().method()} ${response.url()}${hint}`);
        }
      });
      await use(problems);
      expect(problems).toEqual([]);
    },
    { auto: true }
  ]
});

export { expect };
