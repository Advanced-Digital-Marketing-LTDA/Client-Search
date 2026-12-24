import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appServices } from '#lib/server/app.js';
import { LEGAL_VERSION } from '#lib/server/legal.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { CHECKED_TEST_COMPANY } from '#lib/server/testing/company.js';
import { startWebApp, type WebApp } from '#lib/server/testing/web.js';
import { load as privacy } from './+page.server.js';
import { load as terms } from '../terms/+page.server.js';
import { load as privacidade } from '../pt/privacidade/+page.server.js';
import { load as termos } from '../pt/termos/+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

describe('the privacy and terms pages', () => {
  it('load the company details and the version in force for all four pages, each in its language, logging each read', () => {
    const expected = { legal: CHECKED_TEST_COMPANY, version: LEGAL_VERSION };
    for (const [load, language] of [[privacy, 'en'], [terms, 'en'], [privacidade, 'pt'], [termos, 'pt']] as const) {
      const logs = captureLogs();
      expect(load({ locals: { log: logs.logger } } as never)).toEqual(expected);
      expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Legal page served', version: LEGAL_VERSION, language }]);
    }
    expect(appServices().legal).toEqual(CHECKED_TEST_COMPANY);
    // Startup's only warning is about the providers the test app has no key for, never the company details.
    expect(app.logs.lines().filter(line => (line.level as number) >= 40).map(line => line.msg)).toEqual(['Hosted providers with no app key stay off for every workspace not on the lifetime plan']);
  });
});
