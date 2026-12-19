import { z } from 'zod';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const origin = z
  .url({ protocol: /^https?$/, abort: true })
  .refine(value => new URL(value).origin === value, 'must be a bare origin such as https://app.example.com, with no path, query or trailing slash');

/** Hosts where a database may be reached without TLS: the same machine, for development and tests. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The only query settings a database URL may carry; any other would let the driver override the checked host, role or TLS. */
const DATABASE_QUERY_KEYS = new Set(['sslmode', 'sslrootcert']);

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
  for (const key of new Set(url.searchParams.keys())) {
    if (!DATABASE_QUERY_KEYS.has(key)) context.addIssue(`must not set ${key}; only sslmode and sslrootcert are allowed`);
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

const webSchema = coreSchema.extend({ DATABASE_URL: databaseUrl });
const migrationSchema = z.object({ MIGRATION_DATABASE_URL: databaseUrl });
const setupSchema = z.object({ DATABASE_SETUP_URL: databaseUrl, MIGRATION_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl });

export type WebEnv = z.infer<typeof webSchema>;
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

/** Everything the web server needs, validated together so one error names every bad variable. */
export function loadWebEnv(source: Record<string, string | undefined> = process.env): WebEnv {
  return parseEnv(webSchema, source);
}

/** The owner-role connection that runs migrations; the web server never reads it. */
export function loadMigrationEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof migrationSchema> {
  return parseEnv(migrationSchema, source);
}

/** The one-time setup needs a superuser connection and the two role connections it creates. */
export function loadSetupEnv(source: Record<string, string | undefined> = process.env): z.infer<typeof setupSchema> {
  return parseEnv(setupSchema, source);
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
