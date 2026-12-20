import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appServices } from '#lib/server/app.js';
import { LEGAL_VERSION } from '#lib/server/legal.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { LEGAL_ENV } from '#lib/server/testing/legal-env.js';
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
  it('load the controller, encarregado and processors from the environment and the version in force for all four pages, logging each read', () => {
    const expected = {
      legal: {
        name: LEGAL_ENV.LEGAL_NAME,
        id: LEGAL_ENV.LEGAL_ID,
        address: LEGAL_ENV.LEGAL_ADDRESS,
        privacyEmail: LEGAL_ENV.LEGAL_PRIVACY_EMAIL.toLowerCase(),
        dpoName: LEGAL_ENV.LEGAL_DPO_NAME,
        hosting: LEGAL_ENV.LEGAL_HOSTING,
        emailProvider: LEGAL_ENV.LEGAL_EMAIL_PROVIDER
      },
      version: LEGAL_VERSION
    };
    for (const load of [privacy, terms, privacidade, termos]) {
      const logs = captureLogs();
      expect(load({ locals: { log: logs.logger } } as never)).toEqual(expected);
      expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Legal page served', version: LEGAL_VERSION }]);
    }
    expect(appServices().legal).toEqual(expected.legal);
  });
});
