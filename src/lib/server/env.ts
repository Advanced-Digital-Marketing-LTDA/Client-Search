import { createECDH } from 'node:crypto';
import { z } from 'zod';
import { credentialValue, DEPLOYMENT_MODES, PROVIDER_IDS, PROVIDERS, type ProviderId } from './providers/registry.js';
import { reportOn, WEB_GROUPS, WORKER_GROUPS, type GroupReport, type SettingGroup } from './settings.js';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const origin = z
  .url({ protocol: /^https?$/, abort: true })
  .refine(value => new URL(value).origin === value, 'must be a bare origin such as https://app.example.com, with no path, query or trailing slash');

/** Hosts reached without TLS only on the same machine: a database or mail catcher for development and tests. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The only query settings a database URL may carry; any other would let the driver override the checked host, role or TLS. */
const DATABASE_QUERY_KEYS = new Set(['sslmode', 'sslrootcert']);

/** Settings of the driver and libpq that an error may name. Any other key may be part of a password, so it is never repeated. */
const REFUSED_QUERY_KEYS = new Set(['host', 'hostaddr', 'port', 'user', 'password', 'dbname', 'options', 'uselibpqcompat', 'ssl', 'sslcert', 'sslkey', 'sslnegotiation']);

/** Whether the driver can decode a URL part: a bare % or an escape that is not UTF-8, such as %FF, cannot be. */
function decodes(part: string): boolean {
  try {
    decodeURIComponent(part);
  } catch {
    return false;
  }
  return true;
}

export const databaseUrl = z.url({ protocol: /^postgres(?:ql)?$/, abort: true }).superRefine((value, context) => {
  const url = new URL(value);
  // An unescaped ? in the password pushes the rest of the URL into the query, so an unknown key may hold the password.
  for (const key of new Set(url.searchParams.keys())) {
    if (REFUSED_QUERY_KEYS.has(key)) context.addIssue(`must not set ${key}; only sslmode and sslrootcert are allowed`);
    else if (!DATABASE_QUERY_KEYS.has(key)) context.addIssue('must percent-encode ? in the role and password as %3F, and set only sslmode and sslrootcert');
    else if (url.searchParams.getAll(key).length > 1) context.addIssue(`must set ${key} only once`);
  }
  const mode = url.searchParams.get('sslmode');
  if (url.username === '' || url.password === '') context.addIssue('must name the database role and its password');
  if (url.pathname.length < 2) context.addIssue('must name the database');
  if (![url.username, url.password, url.pathname].every(decodes)) context.addIssue('must percent-encode the role, password and database as UTF-8, writing % as %25');
  if (mode === 'verify-full' && url.searchParams.get('sslrootcert')) return;
  if (mode === 'disable' && LOCAL_HOSTS.has(url.hostname)) return;
  context.addIssue('must use sslmode=verify-full with sslrootcert=<CA file>; sslmode=disable is allowed only for a database on this machine');
});

const coreSchema = z.object({
  ORIGIN: origin,
  LOG_LEVEL: z.enum(logLevels).default('debug'),
  SOURCE_COMMIT: z.string().regex(/^(?:local|[a-fA-F0-9]{40})$/, 'must be a full GitHub commit SHA or local')
});

/**
 * smtps:// for TLS from the first byte, or smtp:// which then requires STARTTLS; mail goes without TLS only to this
 * machine. A role and password are optional, for relays that trust the server's address, but come together.
 */
export const smtpUrl = z.url({ protocol: /^smtps?$/, abort: true }).superRefine((value, context) => {
  const url = new URL(value);
  if (url.search !== '') context.addIssue('must not carry query settings; TLS follows from smtps:// or smtp://');
  if ((url.username === '') !== (url.password === '')) context.addIssue('must give both the user and the password, or neither');
  if (![url.username, url.password].every(decodes)) context.addIssue('must percent-encode the user and password as UTF-8, writing % as %25');
  if (url.pathname !== '' && url.pathname !== '/') context.addIssue('must not have a path');
});

/** Whether mail to this SMTP URL may skip STARTTLS. */
export function smtpAllowsPlainText(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'smtp:' && LOCAL_HOSTS.has(url.hostname);
}

const emailAddress = z.email().transform(value => value.toLowerCase());

/** The address of a sender written with or without a name. */
export function senderAddress(from: string): string {
  return /^(?:[^<>"\r\n]+ )?<([^<>\s]+)>$/.exec(from)?.[1] ?? from;
}

/** A sender such as alerts@example.com or ClientSearch <alerts@example.com>. */
const emailFrom = z.string().refine(value => z.email().safeParse(senderAddress(value)).success, 'must be an email address, optionally with a name: ClientSearch <alerts@example.com>');

/** 32 random bytes in base64, as `openssl rand -base64 32` prints them. */
const encryptionKey = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/, 'must be 32 random bytes in base64; make one with: openssl rand -base64 32')
  .transform(value => Buffer.from(value, 'base64'));

/** The private key that signs web push notifications: 32 random bytes in base64 that are a key on the P-256 curve, as all but one in four billion are. */
const pushKey = encryptionKey.refine(value => {
  try {
    createECDH('prime256v1').setPrivateKey(value);
  } catch {
    return false;
  }
  return true;
}, 'is not a key on the P-256 curve; make another with: openssl rand -base64 32');

/** Comma-separated emails, such as those of the operators, who must use two-factor sign-in. An empty value is refused as an invalid email. */
const emailList = z
  .string()
  .transform(value => value.split(',').map(part => part.trim()))
  .pipe(z.array(emailAddress));

/** Read by the Node adapter itself; checked here so an app behind an HTTPS proxy cannot start without them. */
const addressHeader = z.string().regex(/^[A-Za-z0-9-]+$/, 'must be a header name such as X-Forwarded-For');
const forwardedDepth = z.string().regex(/^[1-9]\d*$/, 'must be the number of proxies in front of the app, such as 1');

/** The hosted service's own key for each provider field; a self-hosted server saves its keys in settings instead. */
const appKeyFields = Object.fromEntries(PROVIDER_IDS.flatMap(id => PROVIDERS[id].fields.map(field => [field.env, credentialValue.optional()]))) as Record<AppKeyVariable, z.ZodOptional<typeof credentialValue>>;

// Stryker disable next-line StringLiteral: zod reports an issue the same whatever its code; this is the code its types allow.
const CUSTOM = 'custom' as const;

/** Settings that go together are all set or none are, and a self-hosted server takes none of the hosted service's own. */
const checkGroups = (groups: readonly SettingGroup[]) => (value: Record<string, unknown>, context: z.RefinementCtx) => {
  const refuse = (names: readonly string[], message: string) => names.forEach(name => context.addIssue({ code: CUSTOM, path: [name], message }));
  for (const { variables, together, hostedOnly } of groups) {
    const set = variables.filter(name => value[name] !== undefined);
    if (hostedOnly !== null && value.DEPLOYMENT_MODE === 'self-hosted') refuse(set, hostedOnly);
    else if (together && set.length > 0) refuse(variables.filter(name => !set.includes(name)), `must be set with ${set[0]}, or both left unset`);
  }
};

/** What selling plans and credits needs on the hosted service: Stripe's key, on the web server and the worker alike. */
const stripeKey = { STRIPE_SECRET_KEY: z.string().regex(/^[rs]k_(?:live|test)_\w+$/, 'must be a secret or restricted key as Stripe shows it, such as sk_live_...').optional() };
/** What checks that a message comes from Stripe, on the web server only. */
const stripeWebhook = { STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_[\w+/=]+$/, 'must be the signing secret of the webhook endpoint as Stripe shows it, such as whsec_...').optional() };

/** Nobody pays on a self-hosted server, so it takes no list of the accounts that do not. */
function checkFreeAccounts(value: Record<string, unknown>, context: z.RefinementCtx): void {
  const listed = Array.isArray(value.FREE_ACCOUNT_EMAILS) ? value.FREE_ACCOUNT_EMAILS.length : 0;
  if (value.DEPLOYMENT_MODE === 'self-hosted' && listed > 0) context.addIssue({ code: CUSTOM, path: ['FREE_ACCOUNT_EMAILS'], message: 'is read only on the hosted service; on a self-hosted server every account is free' });
}

/** The Android app this server offers: the certificate it is signed with, and where it is downloaded. */
const androidSettings = {
  ANDROID_CERT_SHA256: z.string().regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/, 'must be the SHA-256 fingerprint of the signing certificate as keytool shows it: 32 pairs of capital hex digits with colons between').optional(),
  ANDROID_APP_URL: z.url({ protocol: /^https$/, error: 'must be the https:// address the app is downloaded from' }).optional()
};

/** Android opens the app's pages without an address bar only when the server vouches for its certificate, so no app is offered without it. */
function checkAndroid(value: Record<string, unknown>, context: z.RefinementCtx): void {
  if (value.ANDROID_APP_URL !== undefined && value.ANDROID_CERT_SHA256 === undefined) context.addIssue({ code: CUSTOM, path: ['ANDROID_CERT_SHA256'], message: 'must be set with ANDROID_APP_URL: the certificate that app is signed with' });
}

/** What reaching the providers needs, on the web server and the worker alike. */
const providerSettings = {
  DEPLOYMENT_MODE: z.enum(DEPLOYMENT_MODES, 'must be hosted or self-hosted'),
  PROVIDER_KEY_ENCRYPTION_KEY: encryptionKey,
  ...appKeyFields
};

const webSchema = coreSchema
  .extend({
    DATABASE_URL: databaseUrl,
    SMTP_URL: smtpUrl,
    EMAIL_FROM: emailFrom,
    TOTP_ENCRYPTION_KEY: encryptionKey,
    ADMIN_EMAILS: emailList,
    FREE_ACCOUNT_EMAILS: emailList.default([]),
    PUSH_PRIVATE_KEY: pushKey,
    ADDRESS_HEADER: addressHeader.optional(),
    XFF_DEPTH: forwardedDepth.optional(),
    ...providerSettings,
    ...stripeKey,
    ...stripeWebhook,
    ...androidSettings
  })
  // Checked even when other settings are bad, so one error still names every bad variable.
  .superRefine(checkGroups(WEB_GROUPS), { when: () => true })
  .superRefine(checkFreeAccounts, { when: () => true })
  .superRefine(checkAndroid, { when: () => true })
  // Runs even when either key failed its own check, so it compares them only when both are keys.
  .refine(value => !(Buffer.isBuffer(value.PROVIDER_KEY_ENCRYPTION_KEY) && Buffer.isBuffer(value.TOTP_ENCRYPTION_KEY) && value.PROVIDER_KEY_ENCRYPTION_KEY.equals(value.TOTP_ENCRYPTION_KEY)), {
    path: ['PROVIDER_KEY_ENCRYPTION_KEY'],
    message: 'must differ from TOTP_ENCRYPTION_KEY; make one with: openssl rand -base64 32',
    // Checked even when other settings are bad, so one error still names every bad variable.
    when: () => true
  })
  .refine(value => !String(value.ORIGIN).startsWith('https:') || value.ADDRESS_HEADER !== undefined, {
    path: ['ADDRESS_HEADER'],
    message: "must name the header the HTTPS proxy sets with the visitor's address, such as X-Forwarded-For; without it every visitor shares the proxy's address and its rate limits",
    // Checked even when other settings are bad, so one error still names every bad variable.
    when: () => true
  });
const migrationSchema = z.object({ LOG_LEVEL: coreSchema.shape.LOG_LEVEL, MIGRATION_DATABASE_URL: databaseUrl });
const retentionSchema = z.object({ LOG_LEVEL: coreSchema.shape.LOG_LEVEL, DATABASE_URL: databaseUrl });
const workerSchema = z
  .object({
    DATABASE_URL: databaseUrl,
    LOG_LEVEL: coreSchema.shape.LOG_LEVEL,
    // The worker answers its own health check here; the image sets both, as for the web server.
    HOST: z.string().min(1, 'must name the address to listen on, such as 0.0.0.0').default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    // The emails of new finds link to the app at ORIGIN.
    ORIGIN: origin,
    SMTP_URL: smtpUrl,
    EMAIL_FROM: emailFrom,
    PUSH_PRIVATE_KEY: pushKey,
    ...providerSettings,
    ...stripeKey
  })
  // Checked even when other settings are bad, so one error still names every bad variable.
  .superRefine(checkGroups(WORKER_GROUPS), { when: () => true });
const setupSchema = z.object({ LOG_LEVEL: coreSchema.shape.LOG_LEVEL, DATABASE_SETUP_URL: databaseUrl, MIGRATION_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl });
/** Coolify's own address and a token for its API. The token can change every resource of its team, so it never travels without TLS. */
const provisionSchema = z.object({
  LOG_LEVEL: coreSchema.shape.LOG_LEVEL,
  COOLIFY_URL: origin.refine(value => value.startsWith('https:') || LOCAL_HOSTS.has(new URL(value).hostname), 'must start with https://; plain http is allowed only for a Coolify on this machine'),
  COOLIFY_TOKEN: z.string().regex(/^\d+\|\w+$/, 'must be an API token as Coolify shows it, such as 1|abc...'),
  GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'must be the repository Coolify deploys, as owner/name')
});

/** What a process can start without: how each of those settings is, for the logs and the admin's settings page. */
type OptionalSettings = { optional: GroupReport[] };
export type WebEnv = z.infer<typeof webSchema> & OptionalSettings;
/** The environment variables that hold the hosted service's own provider keys. */
type AppKeyVariable = (typeof PROVIDERS)[ProviderId]['fields'][number]['env'];
export type LogLevel = (typeof logLevels)[number];

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Parses environment values against a schema, collecting every problem into one ConfigError. */
export function parseEnv<T extends z.ZodType>(schema: T, source: Record<string, string | undefined>): z.infer<T> {
  const result = schema.safeParse(source);
  if (result.success) return result.data;
  throw new ConfigError(result.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
}

/**
 * Parses a server's environment. A problem in a group of settings it can start without turns that whole group off and is
 * reported with it; any other problem stops the start. Hosting panels keep a variable with no value as an empty one, so
 * an empty setting the server can do without counts as missing.
 */
function parseServerEnv<T extends z.ZodType<object>>(schema: T, groups: readonly SettingGroup[], source: Record<string, string | undefined>): z.infer<T> & OptionalSettings {
  const names = new Set(groups.flatMap(group => group.variables));
  const without = (left: (name: string) => boolean, from: Record<string, string | undefined>) => Object.fromEntries(Object.entries(from).filter(([name]) => !left(name)));
  const given = without(name => (names.has(name) || name === 'FREE_ACCOUNT_EMAILS') && !source[name]?.trim(), source);
  const issues = schema.safeParse(given).error?.issues ?? [];
  const problems = new Map(issues.map(issue => [String(issue.path[0]), issue.message]));
  const off = new Set(groups.filter(group => group.variables.some(name => problems.has(name))).flatMap(group => group.variables));
  const env = parseEnv(schema, without(name => off.has(name), given));
  return { ...env, optional: reportOn(groups, given.DEPLOYMENT_MODE, new Set(Object.keys(given)), problems) };
}

/** Everything the web server needs, validated together so one error names every bad variable it cannot start without. */
export function loadWebEnv(source: Record<string, string | undefined> = process.env): WebEnv {
  return parseServerEnv(webSchema, WEB_GROUPS, source);
}

/** The owner-role connection that runs migrations; the web server never reads it. */
export function loadMigrationEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof migrationSchema> {
  return parseEnv(migrationSchema, source);
}

/** The retention sweep connects as the app role, which may delete rows but not change tables. */
export function loadRetentionEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof retentionSchema> {
  return parseEnv(retentionSchema, source);
}

/** The worker connects as the app role, like the web server, and runs the background jobs. */
export function loadWorkerEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof workerSchema> & OptionalSettings {
  return parseServerEnv(workerSchema, WORKER_GROUPS, source);
}

/** The one-time setup needs a superuser connection and the two role connections it creates. */
export function loadSetupEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof setupSchema> {
  return parseEnv(setupSchema, source);
}

/** The one-time setup in Coolify reaches its API and finds the app by its repository. */
export function loadProvisionEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof provisionSchema> {
  return parseEnv(provisionSchema, source);
}

/** The configured log level, or undefined when LOG_LEVEL is invalid (startup validation then reports it). */
export function logLevelOf(source: Record<string, string | undefined> = process.env): LogLevel | undefined {
  const result = coreSchema.shape.LOG_LEVEL.safeParse(source.LOG_LEVEL);
  return result.success ? result.data : undefined;
}

/** Validates a build marker the same way the runtime does. */
export function sourceCommitOf(source: Record<string, string | undefined> = process.env): string {
  return parseEnv(coreSchema.pick({ SOURCE_COMMIT: true }), source).SOURCE_COMMIT;
}
