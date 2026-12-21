import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { appKeysOf, credentialValue, DEPLOYMENT_MODES, keySourceFor, PROVIDER_IDS, PROVIDERS } from './registry.js';

const anyProvider = fc.constantFrom(...PROVIDER_IDS);

describe('keySourceFor', () => {
  it('uses the workspace’s own keys on a self-hosted server, whatever the plan', async () => {
    await fc.assert(fc.property(anyProvider, fc.boolean(), (provider, lifetime) => {
          expect(keySourceFor('self-hosted', lifetime, provider)).toBe('workspace');
        }));
  });

  it('uses the app’s keys on a hosted plan', async () => {
    await fc.assert(fc.property(anyProvider, provider => {
          expect(keySourceFor('hosted', false, provider)).toBe('app');
        }));
  });

  it('uses the workspace’s own keys on the lifetime plan, except for Telegram alerts, which stay the app’s', () => {
    for (const provider of PROVIDER_IDS) expect(keySourceFor('hosted', true, provider)).toBe(provider === 'telegram' ? 'app' : 'workspace');
  });

  it('knows both modes', () => {
    expect(DEPLOYMENT_MODES).toEqual(['hosted', 'self-hosted']);
  });
});

describe('the providers', () => {
  it('each name a distinct environment variable for every field', () => {
    const names = PROVIDER_IDS.flatMap(id => PROVIDERS[id].fields.map(field => field.env));
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(PROVIDERS.brightdata.fields.map(field => field.env)).toEqual(['BRIGHT_DATA_API_KEY', 'BRIGHT_DATA_ZONE']);
    expect(PROVIDERS.dataforseo.fields.map(field => field.env)).toEqual(['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD']);
  });
});

describe('appKeysOf', () => {
  it('gathers each provider whose values are all set, by field', () => {
    expect(appKeysOf({ PERPLEXITY_API_KEY: 'pplx', BRIGHT_DATA_API_KEY: 'bd', BRIGHT_DATA_ZONE: 'serp', DATAFORSEO_LOGIN: 'half', TELEGRAM_BOT_TOKEN: '1:a', OTHER: 'x' })).toEqual({
      perplexity: { apiKey: 'pplx' },
      brightdata: { apiKey: 'bd', zone: 'serp' },
      telegram: { botToken: '1:a' }
    });
    expect(appKeysOf({})).toEqual({});
  });
});

describe('credentialValue', () => {
  const printable = fc.stringMatching(/^[\x21-\x7e]{1,500}$/);

  it('accepts any value of printable characters without spaces, up to 500 long', async () => {
    await fc.assert(fc.property(printable, value => {
          expect(credentialValue.safeParse(value)).toEqual({ success: true, data: value });
        }));
  });

  it('refuses an empty value, a space, a control character or a value over 500 long', async () => {
    await fc.assert(
      fc.property(printable, fc.integer({ min: 0, max: 20 }), fc.constantFrom(' ', '\t', '\n', '\u0000', '\u007f', 'é', '\u200b'), (value, at, bad) => {
        const index = Math.min(at, value.length);
        expect(credentialValue.safeParse(value.slice(0, index) + bad + value.slice(index)).success).toBe(false);
      })
    );
    expect(credentialValue.safeParse('').success).toBe(false);
    expect(credentialValue.safeParse('k'.repeat(501)).success).toBe(false);
    expect(credentialValue.safeParse('k'.repeat(500)).success).toBe(true);
    expect(credentialValue.safeParse('a b').error?.issues[0]?.message).toBe('must be the value from the provider’s dashboard, with no spaces');
  });
});
