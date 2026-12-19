/** Describes an error caught by a SvelteKit handleError hook for logging and for the error page. */
export type CaughtKind = 'app' | 'framework' | 'unknown' | 'validation';

export interface ErrorReport {
  status: number;
  level: 'debug' | 'warn' | 'error';
  publicMessage: string;
}

/** Decides how loud an error is in the logs and what the visitor sees, without hiding the underlying error. */
export function reportFor(kind: CaughtKind, status: number): ErrorReport {
  if (status === 404) return { status, level: 'debug', publicMessage: 'Page not found' };
  if (status >= 500 || kind === 'unknown') return { status, level: 'error', publicMessage: 'Something went wrong' };
  return { status, level: 'warn', publicMessage: 'Something went wrong' };
}

export function statusOf(kind: CaughtKind, error: unknown): number {
  if (kind === 'unknown') return 500;
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') return error.status;
  return 500;
}
