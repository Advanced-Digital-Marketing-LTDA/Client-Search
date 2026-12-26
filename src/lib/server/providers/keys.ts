import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { open, seal } from '../auth/secret-box.js';
import type { Queryable } from '../db/client.js';
import { providerKeys, workspaces } from '../db/schema.js';
import { appKeysOf, credentialValue, keySourceFor, PROVIDER_IDS, PROVIDERS, type Credentials, type DeploymentMode, type KeySource, type ProviderId } from './registry.js';

/** What deciding on a key needs: where the app runs, its own keys on the hosted service, and the key that seals saved ones. */
export interface KeySettings {
  mode: DeploymentMode;
  appKeys: Partial<Record<ProviderId, Credentials>>;
  sealKey: Buffer;
}

/** The validated settings a process that reaches providers reads: the web server's and the worker's. */
export type ProviderEnv = Readonly<Record<string, unknown>> & { DEPLOYMENT_MODE: DeploymentMode; PROVIDER_KEY_ENCRYPTION_KEY: Buffer };

/** The key settings from the environment. Warns when the hosted service lacks an app key, which keeps that provider off. */
export function keySettingsOf(env: ProviderEnv, logger: Logger): KeySettings {
  const keys: KeySettings = { mode: env.DEPLOYMENT_MODE, appKeys: appKeysOf(env), sealKey: env.PROVIDER_KEY_ENCRYPTION_KEY };
  const withoutAppKey = PROVIDER_IDS.filter(provider => !(provider in keys.appKeys));
  if (keys.mode === 'hosted' && withoutAppKey.length > 0) logger.warn({ providers: withoutAppKey }, 'Hosted providers with no app key stay off for every workspace not on the lifetime plan');
  return keys;
}

export interface ResolvedKey {
  source: KeySource;
  credentials: Credentials;
}

export interface ProviderKeyStatus {
  provider: ProviderId;
  source: KeySource;
  /** Whether the key this workspace would use is there, so the provider's source runs. */
  on: boolean;
  /** When the workspace saved its own key, if it did. */
  savedAt: Date | null;
  /** Whether the saved key this workspace would use no longer opens or fits its provider, so it must be saved again. */
  unreadable: boolean;
}

/** Exactly the provider's fields, each a valid value. */
export function credentialsSchema(provider: ProviderId) {
  return z.strictObject(Object.fromEntries(PROVIDERS[provider].fields.map(field => [field.id, credentialValue])));
}

/** Binds a sealed key to its row, so a value copied to another workspace or provider does not open. */
const contextOf = (workspaceId: string, provider: ProviderId) => Buffer.from(`provider-key:${workspaceId}:${provider}`);

const rowOf = (workspaceId: string, provider: ProviderId) => and(eq(providerKeys.workspaceId, workspaceId), eq(providerKeys.provider, provider));

/** Encrypts and saves a workspace's key for a provider, replacing any it had. */
export async function saveProviderKey(db: Queryable, logger: Logger, sealKey: Buffer, workspaceId: string, provider: ProviderId, credentials: Credentials, now: Date): Promise<void> {
  const parsed = credentialsSchema(provider).safeParse(credentials);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => String(issue.path[0] ?? '(root)'));
    logger.error({ workspaceId, provider, fields }, 'Provider key values are invalid');
    throw new Error(`${PROVIDERS[provider].name} key values are invalid: ${fields.join(', ')}`);
  }
  const sealed = seal(sealKey, Buffer.from(JSON.stringify(parsed.data)), contextOf(workspaceId, provider));
  await db
    .insert(providerKeys)
    .values({ workspaceId, provider, sealed, savedAt: now })
    .onConflictDoUpdate({ target: [providerKeys.workspaceId, providerKeys.provider], set: { sealed, savedAt: now } });
  logger.debug({ workspaceId, provider }, 'Provider key saved');
}

/** Deletes a workspace's own key for a provider. Returns whether there was one. */
export async function removeProviderKey(db: Queryable, logger: Logger, workspaceId: string, provider: ProviderId): Promise<boolean> {
  const removed = (await db.delete(providerKeys).where(rowOf(workspaceId, provider)).returning({ provider: providerKeys.provider })).length > 0;
  logger.debug({ workspaceId, provider, removed }, 'Provider key removed');
  return removed;
}

/** Whether a workspace is on the lifetime plan. Throws, after logging, when it does not exist. */
export async function isLifetime(db: Queryable, logger: Logger, workspaceId: string): Promise<boolean> {
  const [workspace] = await db.select({ lifetimeAt: workspaces.lifetimeAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) {
    logger.error({ workspaceId }, 'Workspace does not exist');
    throw new Error(`Workspace ${workspaceId} does not exist`);
  }
  return workspace.lifetimeAt !== null;
}

/**
 * Whether a saved key no longer opens or fits its provider. The reason it does not is logged at error by `openSaved`, and
 * the settings page shows the key as unreadable, so the owner sees it and saves it again.
 */
function isUnreadable(logger: Logger, sealKey: Buffer, workspaceId: string, provider: ProviderId, sealed: Buffer): boolean {
  try {
    openSaved(logger, sealKey, workspaceId, provider, sealed);
  } catch {
    return true;
  }
  return false;
}

/** A saved key that is gone, or no longer opens or fits its provider: it works again only once the workspace saves it again. */
export class UnreadableKey extends Error {}

/** Decrypts a saved key and checks it still fits its provider. */
function openSaved(logger: Logger, sealKey: Buffer, workspaceId: string, provider: ProviderId, sealed: Buffer): Credentials {
  const name = PROVIDERS[provider].name;
  let text: string;
  try {
    text = open(sealKey, sealed, contextOf(workspaceId, provider)).toString('utf8');
  } catch (cause) {
    logger.error({ workspaceId, provider, err: cause }, 'Provider key could not be decrypted');
    throw new UnreadableKey(`The ${name} key of workspace ${workspaceId} could not be decrypted; PROVIDER_KEY_ENCRYPTION_KEY may have changed`, { cause });
  }
  // The parser's own error quotes the text it could not read, which is the key, so only the reason is kept.
  const doesNotFit = (reason: string, cause?: z.ZodError): never => {
    logger.error({ workspaceId, provider, reason, err: cause }, 'Provider key holds values that do not fit the provider');
    throw new UnreadableKey(`The ${name} key of workspace ${workspaceId} holds values that do not fit the provider; save it again`, { cause });
  };
  let values: unknown;
  try {
    values = JSON.parse(text);
  } catch {
    return doesNotFit('not JSON');
  }
  const parsed = credentialsSchema(provider).safeParse(values);
  return parsed.success ? parsed.data : doesNotFit('wrong fields', parsed.error);
}

/**
 * The key a workspace's calls to a provider use: the app's own on a hosted plan, the workspace's on the lifetime plan
 * and on a self-hosted server. Null when that key is not there, which leaves the provider's source off.
 */
export async function resolveProviderKey(db: Queryable, logger: Logger, settings: KeySettings, workspaceId: string, provider: ProviderId): Promise<ResolvedKey | null> {
  const source = keySourceFor(settings.mode, await isLifetime(db, logger, workspaceId), provider);
  let credentials: Credentials | undefined;
  if (source === 'app') {
    credentials = settings.appKeys[provider];
  } else {
    const [row] = await db.select({ sealed: providerKeys.sealed }).from(providerKeys).where(rowOf(workspaceId, provider));
    credentials = row && openSaved(logger, settings.sealKey, workspaceId, provider, row.sealed);
  }
  logger.debug({ workspaceId, provider, source, found: credentials !== undefined }, 'Provider key resolved');
  return credentials ? { source, credentials } : null;
}

/** Every provider, with whose key the workspace uses for it, whether that key is there, and when it saved its own. */
export async function providerKeyStatus(db: Queryable, logger: Logger, settings: KeySettings, workspaceId: string): Promise<ProviderKeyStatus[]> {
  const lifetime = await isLifetime(db, logger, workspaceId);
  const saved = new Map(
    (await db.select({ provider: providerKeys.provider, sealed: providerKeys.sealed, savedAt: providerKeys.savedAt }).from(providerKeys).where(eq(providerKeys.workspaceId, workspaceId))).map(row => [row.provider, row])
  );
  logger.debug({ workspaceId, saved: saved.size }, 'Provider key status read');
  return PROVIDER_IDS.map(provider => {
    const source = keySourceFor(settings.mode, lifetime, provider);
    const row = saved.get(provider);
    const savedAt = row?.savedAt ?? null;
    if (source === 'app') return { provider, source, on: settings.appKeys[provider] !== undefined, savedAt, unreadable: false };
    const unreadable = row !== undefined && isUnreadable(logger, settings.sealKey, workspaceId, provider, row.sealed);
    return { provider, source, on: row !== undefined && !unreadable, savedAt, unreadable };
  });
}
