import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { seal } from '../auth/secret-box.js';
import { providerKeys, workspaces } from '../db/schema.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { credentialsSchema, providerKeyStatus, removeProviderKey, resolveProviderKey, saveProviderKey, type KeySettings } from './keys.js';
import { PROVIDER_IDS, PROVIDERS, type ProviderId } from './registry.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const sealKey = randomBytes(32);
const quiet = () => captureLogs().logger;
const at = new Date('2026-12-21T09:00:00.000Z');
const newWorkspace = async (lifetimeAt: Date | null = null) => (await db.insert(workspaces).values({ name: 'Keys test', lifetimeAt }).returning({ id: workspaces.id }))[0]!.id;
const settings = (mode: KeySettings['mode'], appKeys: KeySettings['appKeys'] = {}): KeySettings => ({ mode, appKeys, sealKey });
const sealedOf = async (workspaceId: string, provider: ProviderId) => (await db.select().from(providerKeys).where(and(eq(providerKeys.workspaceId, workspaceId), eq(providerKeys.provider, provider))))[0];
/** Values for every field of a provider, each unique to this call. */
const valuesFor = (provider: ProviderId) => Object.fromEntries(PROVIDERS[provider].fields.map(field => [field.id, `${field.id}-${randomUUID()}`]));
const anyProvider = fc.constantFrom(...PROVIDER_IDS);
/** Whose key each case uses, written out by hand rather than derived from the rule under test. */
const EXPECTED_SOURCE = {
  'self-hosted': { lifetime: { telegram: 'workspace', 'other provider': 'workspace' }, 'other plan': { telegram: 'workspace', 'other provider': 'workspace' } },
  hosted: { lifetime: { telegram: 'app', 'other provider': 'workspace' }, 'other plan': { telegram: 'app', 'other provider': 'app' } }
} as const;

describe('saving and resolving a workspace’s key', () => {
  it('round-trips every provider’s values, stored only encrypted', async () => {
    const workspaceId = await newWorkspace();
    for (const provider of PROVIDER_IDS) {
      const values = valuesFor(provider);
      const logs = captureLogs();
      await saveProviderKey(db, logs.logger, sealKey, workspaceId, provider, values, at);
      expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Provider key saved', workspaceId, provider }]);
      expect(JSON.stringify(logs.lines())).not.toContain(Object.values(values)[0]);
      const row = (await sealedOf(workspaceId, provider))!;
      expect(row.savedAt).toEqual(at);
      for (const value of Object.values(values)) expect(row.sealed.includes(Buffer.from(value))).toBe(false);
      expect(await resolveProviderKey(db, quiet(), settings('self-hosted'), workspaceId, provider)).toEqual({ source: 'workspace', credentials: values });
    }
  });

  it('replaces a saved key, keeping one row', async () => {
    const workspaceId = await newWorkspace();
    await saveProviderKey(db, quiet(), sealKey, workspaceId, 'brave', { apiKey: 'first' }, at);
    const later = new Date(at.getTime() + 60_000);
    await saveProviderKey(db, quiet(), sealKey, workspaceId, 'brave', { apiKey: 'second' }, later);
    expect(await db.select().from(providerKeys).where(eq(providerKeys.workspaceId, workspaceId))).toMatchObject([{ provider: 'brave', savedAt: later }]);
    expect(await resolveProviderKey(db, quiet(), settings('self-hosted'), workspaceId, 'brave')).toEqual({ source: 'workspace', credentials: { apiKey: 'second' } });
  });

  it('refuses values that do not fit the provider, saving nothing', async () => {
    const workspaceId = await newWorkspace();
    await expect(saveProviderKey(db, quiet(), sealKey, workspaceId, 'brightdata', { apiKey: 'bd' }, at)).rejects.toThrow(/^Bright Data key values are invalid: zone$/);
    await expect(saveProviderKey(db, quiet(), sealKey, workspaceId, 'dataforseo', { login: 'a b', password: 'c d' }, at)).rejects.toThrow(/^DataForSEO key values are invalid: login, password$/);
    const logs = captureLogs();
    await expect(saveProviderKey(db, logs.logger, sealKey, workspaceId, 'brave', { apiKey: 'ok', extra: 'x' }, at)).rejects.toThrow(/^Brave key values are invalid: \(root\)$/);
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Provider key values are invalid', workspaceId, provider: 'brave', fields: ['(root)'] }]);
    expect(JSON.stringify(logs.lines())).not.toContain('"ok"');
    expect(await db.select().from(providerKeys).where(eq(providerKeys.workspaceId, workspaceId))).toEqual([]);
  });

  it('does not open a key copied to another workspace or provider, or after the encryption key changed', async () => {
    const [owner, other] = [await newWorkspace(), await newWorkspace()];
    await saveProviderKey(db, quiet(), sealKey, owner, 'tavily', { apiKey: 'tvly-secret' }, at);
    const { sealed } = (await sealedOf(owner, 'tavily'))!;
    await db.insert(providerKeys).values([
      { workspaceId: other, provider: 'tavily', sealed, savedAt: at },
      { workspaceId: owner, provider: 'exa', sealed, savedAt: at }
    ]);
    for (const [workspaceId, provider, name] of [
      [other, 'tavily', 'Tavily'],
      [owner, 'exa', 'Exa']
    ] as const) {
      const logs = captureLogs();
      const failure = resolveProviderKey(db, logs.logger, settings('self-hosted'), workspaceId, provider);
      await expect(failure).rejects.toThrow(`The ${name} key of workspace ${workspaceId} could not be decrypted; PROVIDER_KEY_ENCRYPTION_KEY may have changed`);
      await expect(failure).rejects.toMatchObject({ cause: { message: 'Unsupported state or unable to authenticate data' } });
      expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Provider key could not be decrypted', workspaceId, provider }]);
    }
    await expect(resolveProviderKey(db, quiet(), { ...settings('self-hosted'), sealKey: randomBytes(32) }, owner, 'tavily')).rejects.toThrow('could not be decrypted');
  });

  it('refuses a stored key whose values do not fit the provider', async () => {
    const workspaceId = await newWorkspace();
    for (const [stored, cause, reason] of [
      ['{"apiKey":"two words"}', z.ZodError, 'wrong fields'],
      ['{"key":"x"}', z.ZodError, 'wrong fields'],
      ['sk-live-not-json', undefined, 'not JSON']
    ] as const) {
      const sealed = seal(sealKey, Buffer.from(stored), Buffer.from(`provider-key:${workspaceId}:exa`));
      await db.insert(providerKeys).values({ workspaceId, provider: 'exa', sealed, savedAt: at }).onConflictDoUpdate({ target: [providerKeys.workspaceId, providerKeys.provider], set: { sealed } });
      const logs = captureLogs();
      const failure = resolveProviderKey(db, logs.logger, settings('self-hosted'), workspaceId, 'exa');
      await expect(failure).rejects.toThrow(`The Exa key of workspace ${workspaceId} holds values that do not fit the provider; save it again`);
      const thrown: unknown = await failure.catch((error: Error) => error.cause);
      if (cause) expect(thrown).toBeInstanceOf(cause);
      else expect(thrown).toBeUndefined();
      // Not even the parser's message, which quotes the text it could not read.
      await failure.catch(() => undefined);
      expect(JSON.stringify(logs.lines())).not.toContain(stored);
      expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Provider key holds values that do not fit the provider', workspaceId, provider: 'exa', reason }]);
    }
  });

  it('removes a saved key, and says when there was none', async () => {
    const workspaceId = await newWorkspace();
    await saveProviderKey(db, quiet(), sealKey, workspaceId, 'xai', { apiKey: 'xai-key' }, at);
    const logs = captureLogs();
    expect(await removeProviderKey(db, logs.logger, workspaceId, 'xai')).toBe(true);
    expect(await removeProviderKey(db, logs.logger, workspaceId, 'xai')).toBe(false);
    expect(logs.lines()).toMatchObject([
      { level: 20, msg: 'Provider key removed', workspaceId, provider: 'xai', removed: true },
      { level: 20, msg: 'Provider key removed', workspaceId, provider: 'xai', removed: false }
    ]);
    expect(await resolveProviderKey(db, quiet(), settings('self-hosted'), workspaceId, 'xai')).toBeNull();
  });

  it('goes with its workspace', async () => {
    const workspaceId = await newWorkspace();
    await saveProviderKey(db, quiet(), sealKey, workspaceId, 'gemini', { apiKey: 'gemini-key' }, at);
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    expect(await sealedOf(workspaceId, 'gemini')).toBeUndefined();
  });
});

describe('resolveProviderKey', () => {
  it('uses the key the mode and plan call for, or none', async () => {
    const [hosted, lifetime] = [await newWorkspace(), await newWorkspace(at)];
    await fc.assert(
      fc.asyncProperty(anyProvider, fc.boolean(), fc.boolean(), fc.boolean(), fc.constantFrom('hosted' as const, 'self-hosted' as const), async (provider, isLifetime, saved, appHas, mode) => {
        const workspaceId = isLifetime ? lifetime : hosted;
        const own = valuesFor(provider);
        const app = valuesFor(provider);
        if (saved) await saveProviderKey(db, quiet(), sealKey, workspaceId, provider, own, at);
        else await removeProviderKey(db, quiet(), workspaceId, provider);
        const logs = captureLogs();
        const resolved = await resolveProviderKey(db, logs.logger, settings(mode, appHas ? { [provider]: app } : {}), workspaceId, provider);
        const ownKey = EXPECTED_SOURCE[mode][isLifetime ? 'lifetime' : 'other plan'][provider === 'telegram' ? 'telegram' : 'other provider'] === 'workspace';
        const expected = ownKey ? (saved ? { source: 'workspace', credentials: own } : null) : appHas ? { source: 'app', credentials: app } : null;
        expect(resolved).toEqual(expected);
        expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Provider key resolved', workspaceId, provider, source: ownKey ? 'workspace' : 'app', found: expected !== null }]);
      }),
      { numRuns: 60 }
    );
  });

  it('fails loudly for a workspace that does not exist', async () => {
    const missing = randomUUID();
    await expect(resolveProviderKey(db, quiet(), settings('hosted'), missing, 'perplexity')).rejects.toThrow(`Workspace ${missing} does not exist`);
    const logs = captureLogs();
    await expect(providerKeyStatus(db, logs.logger, settings('hosted'), missing)).rejects.toThrow(`Workspace ${missing} does not exist`);
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Workspace does not exist', workspaceId: missing }]);
  });
});

describe('providerKeyStatus', () => {
  it('lists every provider with whose key it uses, whether it is on and when the workspace saved its own', async () => {
    const workspaceId = await newWorkspace(at);
    await saveProviderKey(db, quiet(), sealKey, workspaceId, 'perplexity', valuesFor('perplexity'), at);
    const logs = captureLogs();
    const status = await providerKeyStatus(db, logs.logger, settings('hosted', { telegram: { botToken: '1:a' }, brave: { apiKey: 'app' } }), workspaceId);
    expect(status.map(row => row.provider)).toEqual(PROVIDER_IDS);
    expect(status.find(row => row.provider === 'perplexity')).toEqual({ provider: 'perplexity', source: 'workspace', on: true, savedAt: at, unreadable: false });
    expect(status.find(row => row.provider === 'brave')).toEqual({ provider: 'brave', source: 'workspace', on: false, savedAt: null, unreadable: false });
    expect(status.find(row => row.provider === 'telegram')).toEqual({ provider: 'telegram', source: 'app', on: true, savedAt: null, unreadable: false });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Provider key status read', workspaceId, saved: 1 }]);
    const hosted = await newWorkspace();
    await saveProviderKey(db, quiet(), sealKey, hosted, 'xai', valuesFor('xai'), at);
    const onHosted = await providerKeyStatus(db, quiet(), settings('hosted', { perplexity: { apiKey: 'app' } }), hosted);
    expect(onHosted.filter(row => row.on).map(row => row.provider)).toEqual(['perplexity']);
    expect(onHosted.find(row => row.provider === 'xai')).toEqual({ provider: 'xai', source: 'app', on: false, savedAt: at, unreadable: false });
  });
});

describe('providerKeyStatus with a key that will not open', () => {
  it('shows it off and unreadable, as the calls that need it would fail, and logs why', async () => {
    const workspaceId = await newWorkspace(at);
    await saveProviderKey(db, quiet(), randomBytes(32), workspaceId, 'tavily', { apiKey: 'tvly-other-key' }, at);
    const sealed = seal(sealKey, Buffer.from('not-json'), Buffer.from(`provider-key:${workspaceId}:exa`));
    await db.insert(providerKeys).values({ workspaceId, provider: 'exa', sealed, savedAt: at });
    const logs = captureLogs();
    const status = await providerKeyStatus(db, logs.logger, settings('self-hosted'), workspaceId);
    expect(status.find(row => row.provider === 'tavily')).toEqual({ provider: 'tavily', source: 'workspace', on: false, savedAt: at, unreadable: true });
    expect(status.find(row => row.provider === 'exa')).toEqual({ provider: 'exa', source: 'workspace', on: false, savedAt: at, unreadable: true });
    expect(logs.lines().filter(line => line.level === 50).map(line => [line.msg, line.provider])).toEqual([
      ['Provider key could not be decrypted', 'tavily'],
      ['Provider key holds values that do not fit the provider', 'exa']
    ]);
    // On a hosted plan these keys are not used, so they are not opened.
    const hosted = await newWorkspace();
    await saveProviderKey(db, quiet(), randomBytes(32), hosted, 'tavily', { apiKey: 'tvly-other-key' }, at);
    const hostedLogs = captureLogs();
    const onHosted = await providerKeyStatus(db, hostedLogs.logger, settings('hosted'), hosted);
    expect(onHosted.find(row => row.provider === 'tavily')).toEqual({ provider: 'tavily', source: 'app', on: false, savedAt: at, unreadable: false });
    expect(hostedLogs.lines().filter(line => line.level === 50)).toEqual([]);
  });
});

describe('credentialsSchema', () => {
  it('takes exactly the provider’s fields, each a valid value', async () => {
    await fc.assert(
      fc.property(anyProvider, provider => {
        const values = valuesFor(provider);
        const schema = credentialsSchema(provider);
        expect(schema.parse(values)).toEqual(values);
        for (const field of PROVIDERS[provider].fields) {
          expect(schema.safeParse({ ...values, [field.id]: undefined }).success).toBe(false);
          expect(schema.safeParse({ ...values, [field.id]: 'two words' }).success).toBe(false);
        }
        expect(schema.safeParse({ ...values, other: 'x' }).success).toBe(false);
      })
    );
  });
});
