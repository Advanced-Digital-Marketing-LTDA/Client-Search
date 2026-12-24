import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, loadMigrationEnv, loadProvisionEnv, loadRetentionEnv, loadSetupEnv, loadWebEnv, loadWorkerEnv, logLevelOf, parseEnv, senderAddress, smtpAllowsPlainText, sourceCommitOf } from './env.js';
import type { GroupReport } from './settings.js';
import { TEST_CERTIFICATE } from './testing/android.js';

const LOCAL_DB = 'postgres://app:secret@127.0.0.1:5432/clientsearch?sslmode=disable';
const KEY = Buffer.alloc(32, 7);
const PROVIDER_KEY = Buffer.alloc(32, 8);
const PUSH_KEY = Buffer.alloc(32, 9);
const db = {
  DATABASE_URL: LOCAL_DB,
  SMTP_URL: 'smtps://mailer:pass@smtp.example:465',
  EMAIL_FROM: 'ClientSearch <alerts@clientsearch.example>',
  TOTP_ENCRYPTION_KEY: KEY.toString('base64'),
  ADMIN_EMAILS: 'Owner@ClientSearch.example',
  ADDRESS_HEADER: 'X-Forwarded-For',
  DEPLOYMENT_MODE: 'hosted',
  PROVIDER_KEY_ENCRYPTION_KEY: PROVIDER_KEY.toString('base64'),
  PUSH_PRIVATE_KEY: PUSH_KEY.toString('base64'),
  STRIPE_SECRET_KEY: 'sk_live_a1',
  STRIPE_WEBHOOK_SECRET: 'whsec_a1'
};
/** What changes on a self-hosted server. */
const selfHosted = { DEPLOYMENT_MODE: 'self-hosted', STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined };
/** What is wrong with the settings a process can start without, by setting. */
const problemsOf = (env: { optional: GroupReport[] }) => Object.fromEntries(env.optional.flatMap(group => group.settings).flatMap(({ name, problem }) => (problem === null ? [] : [[name, problem]])));
const parsedRest = {
  optional: expect.any(Array),
  SMTP_URL: db.SMTP_URL,
  EMAIL_FROM: db.EMAIL_FROM,
  TOTP_ENCRYPTION_KEY: KEY,
  ADMIN_EMAILS: ['owner@clientsearch.example'],
  FREE_ACCOUNT_EMAILS: [],
  ADDRESS_HEADER: 'X-Forwarded-For',
  DEPLOYMENT_MODE: 'hosted',
  PROVIDER_KEY_ENCRYPTION_KEY: PROVIDER_KEY,
  PUSH_PRIVATE_KEY: PUSH_KEY,
  STRIPE_SECRET_KEY: db.STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: db.STRIPE_WEBHOOK_SECRET
};

describe('loadWebEnv', () => {
  it('reads a complete environment', () => {
    const sha = 'a'.repeat(40);
    expect(loadWebEnv({ ...db, ORIGIN: 'https://clientsearch.example', LOG_LEVEL: 'info', SOURCE_COMMIT: sha })).toEqual({
      ORIGIN: 'https://clientsearch.example',
      LOG_LEVEL: 'info',
      SOURCE_COMMIT: sha,
      DATABASE_URL: LOCAL_DB,
      ...parsedRest
    });
  });

  it('uses debug logging when LOG_LEVEL is unset', () => {
    expect(loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local' })).toEqual({ ORIGIN: 'http://localhost:3000', LOG_LEVEL: 'debug', SOURCE_COMMIT: 'local', DATABASE_URL: LOCAL_DB, ...parsedRest });
  });

  it('refuses to start without a build marker', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000' })).toThrow(/^Invalid environment: SOURCE_COMMIT: /);
  });

  it('names every invalid setting in one error', () => {
    const error = (() => {
      try {
        loadWebEnv({ ...db, ORIGIN: 'not a url', LOG_LEVEL: 'loud', SOURCE_COMMIT: 'abc' });
      } catch (caught) {
        return caught;
      }
      throw new Error('expected loadCoreEnv to throw');
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues.map(issue => issue.split(':')[0])).toEqual(['ORIGIN', 'LOG_LEVEL', 'SOURCE_COMMIT']);
  });

  it('reports problems in a message that lists each one', () => {
    const error = new ConfigError(['A: missing', 'B: wrong']);
    expect(error.name).toBe('ConfigError');
    expect(error.message).toBe('Invalid environment: A: missing; B: wrong');
  });

  it('explains what a valid build marker is', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: 'abc' })).toThrow('SOURCE_COMMIT: must be a full GitHub commit SHA or local');
  });

  it('rejects build markers with anything before or after a valid value', () => {
    const sha = 'b'.repeat(40);
    for (const value of [`x${sha}`, `${sha}x`, 'xlocal', 'localx', `${sha}${sha}`]) {
      expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });

  it('rejects schemes that only contain http or https', () => {
    for (const origin of ['xhttps://a.example', 'httpsx://a.example', 'xhttp://a.example']) {
      expect(() => loadWebEnv({ ...db, ORIGIN: origin })).toThrow(/ORIGIN/);
    }
  });

  it('accepts only bare origins', async () => {
    await fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), url => {
        const isBare = new URL(url).origin === url;
        if (isBare) expect(loadWebEnv({ ...db, ORIGIN: url, SOURCE_COMMIT: 'local' }).ORIGIN).toBe(url);
        else expect(() => loadWebEnv({ ...db, ORIGIN: url })).toThrow(/ORIGIN: must be a bare origin/);
      })
    );
    expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example/' })).toThrow(/bare origin/);
    expect(loadWebEnv({ ...db, ORIGIN: 'https://a.example:8443', SOURCE_COMMIT: 'local' }).ORIGIN).toBe('https://a.example:8443');
  });

  it('rejects a missing origin', () => {
    expect(() => loadWebEnv({ ...db })).toThrow(/ORIGIN/);
  });

  it('rejects origins that are not http or https', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'ftp://clientsearch.example' })).toThrow(/ORIGIN/);
  });

  it('accepts only a full 40-character hex commit or local', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEF'), minLength: 40, maxLength: 40 }), sha => {
        expect(loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: sha }).SOURCE_COMMIT).toBe(sha);
      })
    );
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 39 }), short => {
        expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: short })).toThrow(ConfigError);
      })
    );
  });
});

describe('deployment mode and provider keys', () => {
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', ...overrides });

  it('needs to know whether it is the hosted service or a self-hosted server', () => {
    expect(web({ ...selfHosted })().DEPLOYMENT_MODE).toBe('self-hosted');
    for (const value of [undefined, '', 'Hosted', 'selfhosted', 'lifetime']) expect(web({ DEPLOYMENT_MODE: value })).toThrow('Invalid environment: DEPLOYMENT_MODE: must be hosted or self-hosted');
  });

  it('needs its own key for provider keys, apart from the authenticator one', () => {
    for (const value of ['short', Buffer.alloc(31, 1).toString('base64')]) expect(web({ PROVIDER_KEY_ENCRYPTION_KEY: value })).toThrow('Invalid environment: PROVIDER_KEY_ENCRYPTION_KEY: must be 32 random bytes in base64; make one with: openssl rand -base64 32');
    expect(web({ PROVIDER_KEY_ENCRYPTION_KEY: undefined })).toThrow(/^Invalid environment: PROVIDER_KEY_ENCRYPTION_KEY: /);
    expect(web({ PROVIDER_KEY_ENCRYPTION_KEY: db.TOTP_ENCRYPTION_KEY })).toThrow('Invalid environment: PROVIDER_KEY_ENCRYPTION_KEY: must differ from TOTP_ENCRYPTION_KEY; make one with: openssl rand -base64 32');
    // Named alongside other bad settings, so one error still lists every bad variable.
    expect(web({ PROVIDER_KEY_ENCRYPTION_KEY: db.TOTP_ENCRYPTION_KEY, DEPLOYMENT_MODE: 'x', LOG_LEVEL: 'loud' })).toThrow(/PROVIDER_KEY_ENCRYPTION_KEY: must differ from TOTP_ENCRYPTION_KEY/);
  });

  it('reads the app’s own provider keys on the hosted service', () => {
    const env = web({ PERPLEXITY_API_KEY: 'pplx-app', BRIGHT_DATA_API_KEY: 'bd-key', BRIGHT_DATA_ZONE: 'serp_api1', TELEGRAM_BOT_TOKEN: '123:abc' })();
    expect(env).toMatchObject({ PERPLEXITY_API_KEY: 'pplx-app', BRIGHT_DATA_API_KEY: 'bd-key', BRIGHT_DATA_ZONE: 'serp_api1', TELEGRAM_BOT_TOKEN: '123:abc' });
    expect(env).not.toHaveProperty('XAI_API_KEY');
  });

  it('starts without the app keys a self-hosted server takes none of, naming each one', () => {
    const env = web({ ...selfHosted, PERPLEXITY_API_KEY: 'pplx-app', TELEGRAM_BOT_TOKEN: '123:abc' })();
    const refused = 'is read only on the hosted service; on a self-hosted server, save keys under Settings, Provider keys';
    expect(problemsOf(env)).toEqual({ PERPLEXITY_API_KEY: refused, TELEGRAM_BOT_TOKEN: refused });
    for (const name of ['PERPLEXITY_API_KEY', 'TELEGRAM_BOT_TOKEN']) expect(env).not.toHaveProperty(name);
  });

  it('leaves out half of a key that takes two values, and keeps the other keys', () => {
    const half = web({ BRIGHT_DATA_API_KEY: 'bd-key', XAI_API_KEY: 'xai-app' })();
    expect(problemsOf(half)).toEqual({ BRIGHT_DATA_ZONE: 'must be set with BRIGHT_DATA_API_KEY, or both left unset' });
    expect(half).not.toHaveProperty('BRIGHT_DATA_API_KEY');
    expect(half.XAI_API_KEY).toBe('xai-app');
    expect(problemsOf(web({ DATAFORSEO_PASSWORD: 'secret' })())).toEqual({ DATAFORSEO_LOGIN: 'must be set with DATAFORSEO_PASSWORD, or both left unset' });
  });

  it('leaves out a key with spaces in it, and never repeats it', () => {
    const env = web({ XAI_API_KEY: 'xai key' })();
    expect(env).not.toHaveProperty('XAI_API_KEY');
    expect(problemsOf(env)).toEqual({ XAI_API_KEY: 'must be the value from the provider’s dashboard, with no spaces' });
    expect(JSON.stringify(env.optional)).not.toContain('xai key');
  });

  it('does not start with a setting it needs wrong, and then names only those', () => {
    expect(web({ LOG_LEVEL: 'loud', SMTP_URL: '', XAI_API_KEY: 'xai key', STRIPE_SECRET_KEY: 'nope' })).toThrow(/^Invalid environment: LOG_LEVEL: [^;]*; SMTP_URL: [^;]*$/);
  });
});

describe('settings a server can start without', () => {
  const wrong = { XAI_API_KEY: 'x y', BRIGHT_DATA_ZONE: 'a zone', DATAFORSEO_LOGIN: 'a login', STRIPE_SECRET_KEY: 'not stripe’s', STRIPE_WEBHOOK_SECRET: 'not signed', ANDROID_CERT_SHA256: 'not a print', ANDROID_APP_URL: 'not a link' };
  const right = { PERPLEXITY_API_KEY: 'pplx', XAI_API_KEY: 'xai', BRIGHT_DATA_API_KEY: 'bd', BRIGHT_DATA_ZONE: 'serp', DATAFORSEO_LOGIN: 'me', DATAFORSEO_PASSWORD: 'pw', STRIPE_SECRET_KEY: 'sk_live_a1', STRIPE_WEBHOOK_SECRET: 'whsec_a1', ANDROID_CERT_SHA256: TEST_CERTIFICATE, ANDROID_APP_URL: 'https://downloads.example/a.apk' };
  const some = fc.record(Object.fromEntries(Object.entries(right).map(([name, value]) => [name, fc.constantFrom(undefined, '', ' ', value, (wrong as Record<string, string>)[name] ?? 'a b')])));

  it('never stop the start in any mix, are read only while their group is on, and are never repeated', async () => {
    await fc.assert(
      fc.property(some, fc.constantFrom('hosted', 'self-hosted'), fc.constantFrom(loadWebEnv, loadWorkerEnv), (settings, mode, load) => {
        const source = { ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', ...settings, DEPLOYMENT_MODE: mode };
        const env = load(source);
        const read = Object.keys(right).filter(name => (env as Record<string, unknown>)[name] !== undefined);
        const on = env.optional.filter(group => group.on).flatMap(group => group.settings.filter(({ state }) => state === 'set').map(({ name }) => name));
        expect(read.toSorted()).toEqual(on.toSorted());
        for (const value of Object.values(settings)) if (value?.trim() && value.includes(' ')) expect(JSON.stringify(env.optional)).not.toContain(value);
        expect(() => load({ ...source, SMTP_URL: 'nowhere' })).toThrow(/^Invalid environment: SMTP_URL: [^;]*$/);
      })
    );
  });
});

describe('Stripe settings', () => {
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', ...overrides });
  const worker = (overrides: Record<string, string | undefined>) => () => loadWorkerEnv({ ...db, ORIGIN: 'http://localhost:3000', ...overrides });
  const REFUSED = 'is read only on the hosted service; a self-hosted server sells nothing';
  const both = (env: ReturnType<typeof loadWebEnv>) => [env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET];

  it('may be missing on the hosted service, or empty as a hosting panel leaves them', () => {
    for (const value of [undefined, '', '  ']) {
      const env = web({ STRIPE_SECRET_KEY: value, STRIPE_WEBHOOK_SECRET: value })();
      expect(both(env)).toEqual([undefined, undefined]);
      expect(problemsOf(env)).toEqual({});
      expect(worker({ STRIPE_SECRET_KEY: value })()).not.toHaveProperty('STRIPE_SECRET_KEY');
    }
  });

  it('go together on the web server, while the worker reads the key alone', () => {
    const env = web({ STRIPE_WEBHOOK_SECRET: undefined })();
    expect(both(env)).toEqual([undefined, undefined]);
    expect(problemsOf(env)).toEqual({ STRIPE_WEBHOOK_SECRET: 'must be set with STRIPE_SECRET_KEY, or both left unset' });
    const alone = worker({ STRIPE_WEBHOOK_SECRET: undefined })();
    expect(alone.STRIPE_SECRET_KEY).toBe(db.STRIPE_SECRET_KEY);
    expect(worker({})()).not.toHaveProperty('STRIPE_WEBHOOK_SECRET');
    expect(problemsOf(alone)).toEqual({});
  });

  it('are left out on a self-hosted server', () => {
    const env = web({ DEPLOYMENT_MODE: 'self-hosted' })();
    expect(both(env)).toEqual([undefined, undefined]);
    expect(problemsOf(env)).toEqual({ STRIPE_SECRET_KEY: REFUSED, STRIPE_WEBHOOK_SECRET: REFUSED });
    expect(problemsOf(web(selfHosted)())).toEqual({});
    expect(problemsOf(worker({ ...selfHosted, STRIPE_SECRET_KEY: 'sk_live_a1' })())).toEqual({ STRIPE_SECRET_KEY: REFUSED });
  });

  it('take a secret or restricted key and a signing secret, and nothing else, without repeating it', () => {
    for (const key of ['sk_test_a1', 'rk_live_B2']) expect(web({ STRIPE_SECRET_KEY: key })().STRIPE_SECRET_KEY).toBe(key);
    for (const key of ['pk_live_a1', 'sk_live_', 'sk_live_a1 ', 'xsk_live_a1', 'whsec_a1']) {
      const env = web({ STRIPE_SECRET_KEY: key })();
      expect(both(env)).toEqual([undefined, undefined]);
      expect(problemsOf(env)).toEqual({ STRIPE_SECRET_KEY: 'must be a secret or restricted key as Stripe shows it, such as sk_live_...' });
    }
    for (const secret of ['sk_live_a1', 'whsec_', 'whsec_a b']) {
      const env = web({ STRIPE_WEBHOOK_SECRET: secret })();
      expect(both(env)).toEqual([undefined, undefined]);
      expect(problemsOf(env)).toEqual({ STRIPE_WEBHOOK_SECRET: 'must be the signing secret of the webhook endpoint as Stripe shows it, such as whsec_...' });
    }
  });
});

describe('FREE_ACCOUNT_EMAILS', () => {
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', ...overrides });

  it('is a lower-cased list of the free accounts, and none when it is not set', () => {
    expect(web({ FREE_ACCOUNT_EMAILS: ' A@x.example , b@Y.example' })().FREE_ACCOUNT_EMAILS).toEqual(['a@x.example', 'b@y.example']);
    expect(web({})().FREE_ACCOUNT_EMAILS).toEqual([]);
    expect(web({ FREE_ACCOUNT_EMAILS: 'a@x.example,nope' })).toThrow(/^Invalid environment: FREE_ACCOUNT_EMAILS\.1: /);
    expect(web({ FREE_ACCOUNT_EMAILS: '' })().FREE_ACCOUNT_EMAILS).toEqual([]);
  });

  it('is refused on a self-hosted server, where every account is free', () => {
    expect(web({ ...selfHosted, FREE_ACCOUNT_EMAILS: 'a@x.example' })).toThrow(new ConfigError(['FREE_ACCOUNT_EMAILS: is read only on the hosted service; on a self-hosted server every account is free']));
  });
});

describe('Android app settings', () => {
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', ...overrides });

  it('may be left out, and take a certificate alone, but no download without the certificate', () => {
    expect(web({})()).not.toHaveProperty('ANDROID_CERT_SHA256');
    expect(web({ ANDROID_CERT_SHA256: TEST_CERTIFICATE })()).toMatchObject({ ANDROID_CERT_SHA256: TEST_CERTIFICATE });
    const download = 'https://downloads.example/clientsearch.apk';
    expect(web({ ANDROID_CERT_SHA256: TEST_CERTIFICATE, ANDROID_APP_URL: download })()).toMatchObject({ ANDROID_APP_URL: download });
    const uncertified = web({ ANDROID_APP_URL: download })();
    expect(uncertified).not.toHaveProperty('ANDROID_APP_URL');
    expect(problemsOf(uncertified)).toEqual({ ANDROID_CERT_SHA256: 'must be set with ANDROID_APP_URL: the certificate that app is signed with' });
  });

  it('are left out with a fingerprint keytool would not show, or a download without TLS', () => {
    const download = 'https://downloads.example/clientsearch.apk';
    const left = (env: ReturnType<typeof loadWebEnv>) => [env.ANDROID_CERT_SHA256, env.ANDROID_APP_URL];
    for (const bad of [TEST_CERTIFICATE.toLowerCase(), TEST_CERTIFICATE.replaceAll(':', ''), `${TEST_CERTIFICATE}:0A`, TEST_CERTIFICATE.slice(3), ` ${TEST_CERTIFICATE}`]) {
      const env = web({ ANDROID_CERT_SHA256: bad, ANDROID_APP_URL: download })();
      expect(left(env)).toEqual([undefined, undefined]);
      expect(problemsOf(env)).toEqual({ ANDROID_CERT_SHA256: expect.stringMatching(/^must be the SHA-256 fingerprint/) });
    }
    for (const bad of ['http://downloads.example/a.apk', 'a.apk']) {
      const env = web({ ANDROID_CERT_SHA256: TEST_CERTIFICATE, ANDROID_APP_URL: bad })();
      expect(left(env)).toEqual([undefined, undefined]);
      expect(problemsOf(env)).toEqual({ ANDROID_APP_URL: 'must be the https:// address the app is downloaded from' });
    }
  });
});

describe('proxy settings', () => {
  const { ADDRESS_HEADER: _header, ...direct } = db;
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...direct, SOURCE_COMMIT: 'local', ...overrides });

  it('refuses an https origin without the header that carries the visitor address, since every visitor would then share the proxy address and its rate limits', () => {
    expect(web({ ORIGIN: 'https://a.example' })).toThrow(/^Invalid environment: ADDRESS_HEADER: must name the header the HTTPS proxy sets with the visitor's address, such as X-Forwarded-For/);
    for (const header of ['', ' ']) expect(web({ ORIGIN: 'https://a.example', ADDRESS_HEADER: header })).toThrow(/^Invalid environment: ADDRESS_HEADER: /);
  });

  it('names a missing header together with every other bad setting', () => {
    expect(web({ ORIGIN: 'https://a.example', LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL: .*; ADDRESS_HEADER: /);
  });

  it('accepts an https origin with a header and any whole number of proxies, and a local http origin with neither', () => {
    expect(web({ ORIGIN: 'https://a.example', ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: '2' })()).toMatchObject({ ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: '2' });
    expect(web({ ORIGIN: 'https://a.example', ADDRESS_HEADER: 'CF-Connecting-IP' })().ADDRESS_HEADER).toBe('CF-Connecting-IP');
    expect(web({ ORIGIN: 'http://localhost:3000' })().ADDRESS_HEADER).toBeUndefined();
  });

  it('refuses a header that is not a header name and a proxy count that is not a whole number above zero', () => {
    for (const header of ['X Forwarded For', 'X-Forwarded-For:', 'a\nb']) expect(web({ ORIGIN: 'https://a.example', ADDRESS_HEADER: header })).toThrow(/^Invalid environment: ADDRESS_HEADER: must be a header name/);
    for (const depth of ['0', '-1', '1.5', 'one', '', '01']) expect(web({ ORIGIN: 'https://a.example', ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: depth })).toThrow(/^Invalid environment: XFF_DEPTH: must be the number of proxies/);
  });
});

describe('database URLs', () => {
  const web = (url: string | undefined) => () => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: 'local', DATABASE_URL: url });
  const verified = 'postgresql://app:secret@clientsearch-db:5432/clientsearch?sslmode=verify-full&sslrootcert=/etc/ssl/certs/db-ca.crt';

  it('accepts a verified TLS connection to any host', () => {
    expect(web(verified)()).toMatchObject({ DATABASE_URL: verified });
  });

  it('accepts a plain connection only to this machine', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const url = `postgres://app:secret@${host}:5432/clientsearch?sslmode=disable`;
      expect(web(url)().DATABASE_URL).toBe(url);
    }
    for (const host of ['clientsearch-db', '10.0.0.5', 'localhost.example', '127.0.0.2']) {
      expect(web(`postgres://app:secret@${host}:5432/clientsearch?sslmode=disable`)).toThrow('DATABASE_URL: must use sslmode=verify-full with sslrootcert=<CA file>; sslmode=disable is allowed only for a database on this machine');
    }
  });

  it('refuses an unverified connection to this machine unless TLS is explicitly disabled', () => {
    for (const query of ['', '?sslmode=require', '?sslmode=prefer']) {
      expect(web(`postgres://app:secret@127.0.0.1:5432/clientsearch${query}`)).toThrow(/DATABASE_URL: must use sslmode=verify-full/);
    }
  });

  it('refuses every TLS mode that skips checking the server, and verify-full without a CA file', () => {
    for (const query of ['', '?sslmode=require', '?sslmode=prefer', '?sslmode=verify-ca&sslrootcert=/ca.crt', '?sslmode=no-verify', '?sslmode=verify-full', '?sslmode=verify-full&sslrootcert=']) {
      expect(web(`postgres://app:secret@clientsearch-db:5432/clientsearch${query}`)).toThrow(/DATABASE_URL: must use sslmode=verify-full/);
    }
  });

  it('refuses any query setting other than sslmode and sslrootcert, naming it, since the driver would let it override what was checked', () => {
    for (const key of ['host', 'hostaddr', 'port', 'user', 'password', 'dbname', 'options', 'uselibpqcompat', 'ssl', 'sslcert', 'sslkey', 'sslnegotiation']) {
      expect(web(`${verified}&${key}=x`)).toThrow(`DATABASE_URL: must not set ${key}; only sslmode and sslrootcert are allowed`);
    }
    expect(web('postgres://app:secret@127.0.0.1/x?sslmode=disable&host=remote.example')).toThrow('DATABASE_URL: must not set host; only sslmode and sslrootcert are allowed');
  });

  it('never repeats part of a password that an unescaped ? pushed into the query', () => {
    for (const rest of ['hunter2@db.example/cs', 'hunter=2@db.example/cs', 'hunter&x@db.example/cs']) {
      let message = '';
      try {
        web(`postgres://app:50?${rest}`)();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('DATABASE_URL: must percent-encode ? in the role and password as %3F');
      expect(message).not.toContain('hunter');
    }
  });

  it('refuses a URL without a database name', () => {
    expect(web('postgres://app:secret@127.0.0.1:5432?sslmode=disable')).toThrow('DATABASE_URL: must name the database');
    expect(web('postgres://app:secret@127.0.0.1:5432/?sslmode=disable')).toThrow('DATABASE_URL: must name the database');
    expect(web('postgres://app:secret@127.0.0.1:5432/x?sslmode=disable')().DATABASE_URL).toBe('postgres://app:secret@127.0.0.1:5432/x?sslmode=disable');
  });

  it('refuses a role, password or database with a bare % or an escape that is not UTF-8, which the driver could not decode', () => {
    for (const url of ['postgres://a%zz:secret@127.0.0.1/cs?sslmode=disable', 'postgres://app:50%off@127.0.0.1/cs?sslmode=disable', 'postgres://app:secret@127.0.0.1/c%s?sslmode=disable', 'postgres://a%FF:secret@127.0.0.1/cs?sslmode=disable', 'postgres://app:x%C3@127.0.0.1/cs?sslmode=disable', 'postgres://app:secret@127.0.0.1/c%FFs?sslmode=disable']) {
      expect(web(url)).toThrow('DATABASE_URL: must percent-encode the role, password and database as UTF-8, writing % as %25');
    }
    expect(web('postgres://app:caf%C3%A9@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:caf%C3%A9@127.0.0.1/cs?sslmode=disable');
    expect(web('postgres://app:a%2fB%2F%40@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:a%2fB%2F%40@127.0.0.1/cs?sslmode=disable');
    expect(web('postgres://app:50%25off@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:50%25off@127.0.0.1/cs?sslmode=disable');
  });

  it('refuses a repeated sslmode or sslrootcert, since the driver would use the last one', () => {
    expect(web(`${verified}&sslmode=disable`)).toThrow('DATABASE_URL: must set sslmode only once');
    expect(web(`${verified}&sslrootcert=`)).toThrow('DATABASE_URL: must set sslrootcert only once');
  });

  it('refuses a URL without a role or password, or that is not Postgres', () => {
    expect(web('postgres://clientsearch-db:5432/clientsearch?sslmode=verify-full&sslrootcert=/ca.crt')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('postgres://app@127.0.0.1:5432/clientsearch?sslmode=disable')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('postgres://:secret@127.0.0.1:5432/clientsearch?sslmode=disable')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('mysql://app:secret@127.0.0.1/clientsearch?sslmode=disable')).toThrow(/DATABASE_URL/);
    expect(web(undefined)).toThrow(/DATABASE_URL/);
  });

  it('validates the migration, retention and setup connections the same way', () => {
    expect(loadRetentionEnv({ DATABASE_URL: verified, MIGRATION_DATABASE_URL: verified })).toEqual({ DATABASE_URL: verified, LOG_LEVEL: 'debug' });
    expect(() => loadRetentionEnv({ DATABASE_URL: 'postgres://a:p@db/x?sslmode=require' })).toThrow(/^Invalid environment: DATABASE_URL: /);
    expect(loadMigrationEnv({ MIGRATION_DATABASE_URL: verified })).toEqual({ MIGRATION_DATABASE_URL: verified, LOG_LEVEL: 'debug' });
    expect(() => loadMigrationEnv({ MIGRATION_DATABASE_URL: 'postgres://o:p@db/x?sslmode=require' })).toThrow(/^Invalid environment: MIGRATION_DATABASE_URL: /);
    expect(loadSetupEnv({ DATABASE_SETUP_URL: verified, MIGRATION_DATABASE_URL: verified, DATABASE_URL: LOCAL_DB })).toEqual({ DATABASE_SETUP_URL: verified, MIGRATION_DATABASE_URL: verified, DATABASE_URL: LOCAL_DB, LOG_LEVEL: 'debug' });
    const loud = { DATABASE_SETUP_URL: verified, MIGRATION_DATABASE_URL: verified, DATABASE_URL: verified, LOG_LEVEL: 'loud' };
    for (const load of [loadRetentionEnv, loadMigrationEnv, loadSetupEnv]) expect(() => load(loud)).toThrow(/^Invalid environment: LOG_LEVEL: /);
    expect(() => loadSetupEnv({})).toThrow(/DATABASE_SETUP_URL.*MIGRATION_DATABASE_URL.*DATABASE_URL/);
  });
});

describe('loadProvisionEnv', () => {
  const settings = { COOLIFY_URL: 'https://coolify.clientsearch.example', COOLIFY_TOKEN: '12|aBc123', GITHUB_REPOSITORY: 'Example-Org/client.search' };

  it('reads where Coolify is, its token and the repository', () => {
    expect(loadProvisionEnv(settings)).toEqual({ ...settings, LOG_LEVEL: 'debug' });
    expect(loadProvisionEnv({ ...settings, COOLIFY_URL: 'http://127.0.0.1:8000' }).COOLIFY_URL).toBe('http://127.0.0.1:8000');
  });

  it('never sends the token without TLS to another machine, and names every bad setting', () => {
    expect(() => loadProvisionEnv({ ...settings, COOLIFY_URL: 'http://203.0.113.5:8000' })).toThrow(/^Invalid environment: COOLIFY_URL: must start with https:\/\/; plain http is allowed only for a Coolify on this machine$/);
    expect(() => loadProvisionEnv({ ...settings, COOLIFY_URL: 'https://coolify.example/dashboard' })).toThrow(/COOLIFY_URL: must be a bare origin/);
    for (const token of ['abc', 'x1|abc', '1|abc def', '1|']) expect(() => loadProvisionEnv({ ...settings, COOLIFY_TOKEN: token }), token).toThrow(/^Invalid environment: COOLIFY_TOKEN: must be an API token as Coolify shows it, such as 1\|abc\.\.\.$/);
    for (const repository of ['client-search', 'a/b/c', 'https://github.com/a/b', '/b', 'a/']) expect(() => loadProvisionEnv({ ...settings, GITHUB_REPOSITORY: repository }), repository).toThrow(/^Invalid environment: GITHUB_REPOSITORY: must be the repository Coolify deploys, as owner\/name$/);
    expect(() => loadProvisionEnv({})).toThrow(/COOLIFY_URL: .*COOLIFY_TOKEN: .*GITHUB_REPOSITORY: /);
  });
});

describe('loadWorkerEnv', () => {
  const mail = { ORIGIN: 'https://app.clientsearch.example', SMTP_URL: db.SMTP_URL, EMAIL_FROM: db.EMAIL_FROM };
  const providers = { ...mail, PUSH_PRIVATE_KEY: db.PUSH_PRIVATE_KEY, DEPLOYMENT_MODE: 'hosted', PROVIDER_KEY_ENCRYPTION_KEY: db.PROVIDER_KEY_ENCRYPTION_KEY, STRIPE_SECRET_KEY: db.STRIPE_SECRET_KEY };
  const parsedProviders = { ...mail, PUSH_PRIVATE_KEY: PUSH_KEY, DEPLOYMENT_MODE: 'hosted', PROVIDER_KEY_ENCRYPTION_KEY: PROVIDER_KEY, STRIPE_SECRET_KEY: db.STRIPE_SECRET_KEY, optional: expect.any(Array) };

  it('reads the database, log level, health check address, mail and provider settings, listening where the image says by default', () => {
    expect(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, TOTP_ENCRYPTION_KEY: db.TOTP_ENCRYPTION_KEY, ...providers })).toEqual({ DATABASE_URL: LOCAL_DB, LOG_LEVEL: 'debug', HOST: '0.0.0.0', PORT: 3000, ...parsedProviders });
    expect(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, LOG_LEVEL: 'warn', HOST: '127.0.0.1', PORT: '4331', ...providers })).toEqual({ DATABASE_URL: LOCAL_DB, LOG_LEVEL: 'warn', HOST: '127.0.0.1', PORT: 4331, ...parsedProviders });
    expect(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, PORT: '65535', ...providers }).PORT).toBe(65_535);
    expect(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, PORT: '1', ...providers }).PORT).toBe(1);
    expect(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, ...providers, PERPLEXITY_API_KEY: 'pplx-app' }).PERPLEXITY_API_KEY).toBe('pplx-app');
  });

  it('names every bad setting at once', () => {
    expect(() => loadWorkerEnv({ DATABASE_URL: 'postgres://a:p@db/x?sslmode=require', LOG_LEVEL: 'loud', HOST: '', PORT: '65536', ...providers })).toThrow(
      /^Invalid environment: DATABASE_URL: .*; LOG_LEVEL: .*; HOST: must name the address to listen on, such as 0\.0\.0\.0; PORT: /
    );
    for (const port of ['0', '3000.5', 'http']) expect(() => loadWorkerEnv({ DATABASE_URL: LOCAL_DB, PORT: port, ...providers })).toThrow(/^Invalid environment: PORT: /);
    expect(() => loadWorkerEnv({})).toThrow(/^Invalid environment: DATABASE_URL: .*; ORIGIN: .*; SMTP_URL: .*; EMAIL_FROM: .*; PUSH_PRIVATE_KEY: .*; DEPLOYMENT_MODE: must be hosted or self-hosted; PROVIDER_KEY_ENCRYPTION_KEY: /);
  });

  it('checks the app keys as the web server does', () => {
    const half = loadWorkerEnv({ DATABASE_URL: LOCAL_DB, ...providers, BRIGHT_DATA_API_KEY: 'bd-key' });
    expect(problemsOf(half)).toEqual({ BRIGHT_DATA_ZONE: 'must be set with BRIGHT_DATA_API_KEY, or both left unset' });
    expect(half).not.toHaveProperty('BRIGHT_DATA_API_KEY');
    expect(problemsOf(loadWorkerEnv({ DATABASE_URL: LOCAL_DB, ...providers, ...selfHosted, PERPLEXITY_API_KEY: 'pplx-app' }))).toEqual({ PERPLEXITY_API_KEY: 'is read only on the hosted service; on a self-hosted server, save keys under Settings, Provider keys' });
  });
});

describe('mail and sign-in settings', () => {
  const web = (overrides: Record<string, string | undefined>) => () => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: 'local', ...overrides });

  it('accepts smtps:// and smtp:// to any host, with or without a login', () => {
    for (const url of ['smtps://mailer:pass@smtp.example:465', 'smtp://mailer:pass@smtp.example:587', 'smtp://relay.example:25', 'smtp://127.0.0.1:2525', 'smtps://mailer:p%40ss@smtp.example', 'smtps://smtp.example/']) {
      expect(web({ SMTP_URL: url })().SMTP_URL).toBe(url);
    }
  });

  it('refuses an SMTP URL with a user but no password or the reverse, a query, a path, a bad escape or another scheme', () => {
    expect(web({ SMTP_URL: 'smtps://mailer@smtp.example' })).toThrow('SMTP_URL: must give both the user and the password, or neither');
    expect(web({ SMTP_URL: 'smtps://:pass@smtp.example' })).toThrow('SMTP_URL: must give both the user and the password, or neither');
    expect(web({ SMTP_URL: 'smtp://smtp.example?secure=false' })).toThrow('SMTP_URL: must not carry query settings; TLS follows from smtps:// or smtp://');
    expect(web({ SMTP_URL: 'smtp://smtp.example/x' })).toThrow('SMTP_URL: must not have a path');
    expect(web({ SMTP_URL: 'smtps://mailer:50%off@smtp.example' })).toThrow('SMTP_URL: must percent-encode the user and password as UTF-8, writing % as %25');
    expect(web({ SMTP_URL: 'smtps://a%FF:pass@smtp.example' })).toThrow('SMTP_URL: must percent-encode the user and password as UTF-8, writing % as %25');
    for (const url of ['https://smtp.example', 'xsmtp://smtp.example', 'smtpx://smtp.example', undefined]) expect(web({ SMTP_URL: url })).toThrow(/^Invalid environment: SMTP_URL: /);
  });

  it('lets mail skip STARTTLS only for plain smtp:// to this machine', () => {
    for (const url of ['smtp://127.0.0.1:2525', 'smtp://localhost:1025', 'smtp://[::1]:25']) expect(smtpAllowsPlainText(url)).toBe(true);
    for (const url of ['smtps://127.0.0.1:465', 'smtp://smtp.example:587', 'smtp://127.0.0.2:25', 'smtp://localhost.example:25']) expect(smtpAllowsPlainText(url)).toBe(false);
  });

  it('accepts a sender as a bare address or a name with an address', () => {
    for (const from of ['alerts@clientsearch.example', 'ClientSearch <alerts@clientsearch.example>', 'Client Search Alerts <a.b@mail.clientsearch.example>', '<alerts@clientsearch.example>']) expect(web({ EMAIL_FROM: from })().EMAIL_FROM).toBe(from);
    for (const from of ['ClientSearch', 'ClientSearch <not-an-email>', '<alerts@clientsearch.example> x', 'A\r\nBcc: x@y.example <alerts@clientsearch.example>', 'A <b@c.example> <d@e.example>', '', undefined]) {
      expect(web({ EMAIL_FROM: from })).toThrow(/^Invalid environment: EMAIL_FROM: /);
    }
    expect(web({ EMAIL_FROM: 'nope' })).toThrow('EMAIL_FROM: must be an email address, optionally with a name: ClientSearch <alerts@example.com>');
  });

  it('takes a push key that is on the P-256 curve, and refuses any other', () => {
    // The curve's order, in hex, is the first number that is no key; the one before it is the last that is.
    const order = 'ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551';
    const last = Buffer.from(order.replace(/1$/, '0'), 'hex');
    expect(web({ PUSH_PRIVATE_KEY: last.toString('base64') })().PUSH_PRIVATE_KEY).toEqual(last);
    for (const hex of [order, '00'.repeat(32), 'ff'.repeat(32)]) expect(web({ PUSH_PRIVATE_KEY: Buffer.from(hex, 'hex').toString('base64') })).toThrow('Invalid environment: PUSH_PRIVATE_KEY: is not a key on the P-256 curve; make another with: openssl rand -base64 32');
    expect(web({ PUSH_PRIVATE_KEY: undefined })).toThrow(/^Invalid environment: PUSH_PRIVATE_KEY: /);
  });

  it('reads the address of a sender with or without a name', () => {
    expect(['ClientSearch <alerts@clientsearch.example>', '<alerts@clientsearch.example>', 'alerts@clientsearch.example'].map(senderAddress)).toEqual(Array(3).fill('alerts@clientsearch.example'));
  });

  it('decodes a 32-byte base64 encryption key and refuses any other length or text', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), bytes => {
        expect(web({ TOTP_ENCRYPTION_KEY: Buffer.from(bytes).toString('base64') })().TOTP_ENCRYPTION_KEY).toEqual(Buffer.from(bytes));
      })
    );
    for (const length of [16, 31, 33, 64]) expect(web({ TOTP_ENCRYPTION_KEY: Buffer.alloc(length, 1).toString('base64') })).toThrow('TOTP_ENCRYPTION_KEY: must be 32 random bytes in base64; make one with: openssl rand -base64 32');
    const key = KEY.toString('base64');
    for (const value of [`x${key}`, `${key}x`, key.replace('=', ''), ` ${key}`, undefined]) expect(web({ TOTP_ENCRYPTION_KEY: value })).toThrow(/^Invalid environment: TOTP_ENCRYPTION_KEY: /);
  });

  it('reads admin emails as a lower-cased list and needs at least one valid address', () => {
    expect(web({ ADMIN_EMAILS: ' A@x.example , b@Y.example' })().ADMIN_EMAILS).toEqual(['a@x.example', 'b@y.example']);
    expect(web({ ADMIN_EMAILS: '' })).toThrow(/^Invalid environment: ADMIN_EMAILS\.0: /);
    expect(web({ ADMIN_EMAILS: 'a@x.example,nope' })).toThrow(/^Invalid environment: ADMIN_EMAILS\.1: /);
    expect(web({ ADMIN_EMAILS: undefined })).toThrow(/^Invalid environment: ADMIN_EMAILS: /);
  });
});

describe('parseEnv', () => {
  it('names nested settings by their dotted path and root problems as (root)', () => {
    expect(() => parseEnv(z.object({ a: z.object({ b: z.string() }) }), { a: undefined })).toThrow(/^Invalid environment: a: /);
    expect(() => parseEnv(z.object({ a: z.object({ b: z.string() }) }), { a: {} as unknown as string })).toThrow(/a\.b: /);
    expect(() => parseEnv(z.object({}).refine(() => false, 'never valid'), {})).toThrow('(root): never valid');
  });
});

describe('logLevelOf', () => {
  it('returns each pino level, debug when unset, and undefined for anything else', async () => {
    for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace']) expect(logLevelOf({ LOG_LEVEL: level })).toBe(level);
    expect(logLevelOf({})).toBe('debug');
    await fc.assert(
      fc.property(fc.string().filter(value => !['fatal', 'error', 'warn', 'info', 'debug', 'trace'].includes(value)), value => {
        expect(logLevelOf({ LOG_LEVEL: value })).toBeUndefined();
      })
    );
  });
});

describe('sourceCommitOf', () => {
  it('accepts exactly what startup validation accepts', () => {
    const upper = 'ABCDEF0123'.repeat(4);
    expect(sourceCommitOf({ SOURCE_COMMIT: upper })).toBe(upper);
    expect(sourceCommitOf({ SOURCE_COMMIT: 'local' })).toBe('local');
    for (const value of [undefined, '', 'LOCAL', 'Local', 'g'.repeat(40)]) {
      expect(() => sourceCommitOf({ SOURCE_COMMIT: value })).toThrow(ConfigError);
      expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });
});
