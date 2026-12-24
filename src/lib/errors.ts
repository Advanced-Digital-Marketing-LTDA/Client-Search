/** Describes an error caught by a SvelteKit handleError hook for logging and for the error page. */
export type CaughtKind = 'app' | 'framework' | 'unknown' | 'validation';

export type ReportLevel = 'debug' | 'warn' | 'error';

/** Status of the response a request produced, mapped to the log level it deserves. 404s are routine; other 4xx are warnings. */
export function levelForStatus(status: number): ReportLevel {
  if (status >= 500) return 'error';
  if (status >= 400 && status !== 404) return 'warn';
  return 'debug';
}

export interface ErrorReport {
  level: ReportLevel;
  /** Set only when the visitor must not see the caught error's own message. */
  publicMessage?: string;
}

/**
 * Decides how loud a caught error is and what the visitor sees. Unknown errors are always logged as errors and shown
 * generically, because their messages can hold internal detail. App errors carry a message written for the visitor,
 * and framework and validation errors carry SvelteKit's safe message, so those are passed through.
 */
export function reportFor(kind: CaughtKind, status: number | undefined): ErrorReport {
  if (kind === 'unknown') return { level: 'error', publicMessage: 'Something went wrong' };
  if (status === undefined) return { level: 'warn' };
  return { level: levelForStatus(status) };
}

/** The status SvelteKit attached to an app, framework or validation error. Unknown errors have none: whatever they carry is not the response's. */
export function statusOf(kind: CaughtKind, error: unknown): number | undefined {
  if (kind === 'unknown') return undefined;
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') return error.status;
  return undefined;
}
