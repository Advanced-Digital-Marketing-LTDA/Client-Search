import { z } from 'zod';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const origin = z
  .url({ protocol: /^https?$/, abort: true })
  .refine(value => new URL(value).origin === value, 'must be a bare origin such as https://app.example.com, with no path, query or trailing slash');

const coreSchema = z.object({
  ORIGIN: origin,
  LOG_LEVEL: z.enum(logLevels).default('debug'),
  SOURCE_COMMIT: z.string().regex(/^(?:local|[a-fA-F0-9]{40})$/, 'must be a full GitHub commit SHA or local').default('local')
});

export type CoreEnv = z.infer<typeof coreSchema>;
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

export function loadCoreEnv(source: Record<string, string | undefined> = process.env): CoreEnv {
  return parseEnv(coreSchema, source);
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
