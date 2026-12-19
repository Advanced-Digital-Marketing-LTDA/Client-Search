import { z } from 'zod';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const coreSchema = z.object({
  ORIGIN: z.url({ protocol: /^https?$/ }),
  LOG_LEVEL: z.enum(logLevels).default('debug'),
  SOURCE_COMMIT: z.string().regex(/^(?:local|[a-f0-9]{40})$/i, 'must be a full GitHub commit SHA or local').default('local')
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

export function readLogLevel(source: Record<string, string | undefined> = process.env): LogLevel {
  return parseEnv(coreSchema.pick({ LOG_LEVEL: true }), source).LOG_LEVEL;
}
