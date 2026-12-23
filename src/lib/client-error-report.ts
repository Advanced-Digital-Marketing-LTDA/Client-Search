import type { ClientErrorReport } from './client-error.js';
import { clientErrorLimits } from './client-error-limits.js';

interface Caught {
  requestId: string;
  kind: ClientErrorReport['kind'];
  status: number | undefined;
  url: string;
  routeId: string | null;
  error: unknown;
}

const encoder = new TextEncoder();

/** The start of a text that fits both limits once it is written as JSON, never cut through a character. */
function fit(text: string, { chars, bytes }: { chars: number; bytes: number }): string {
  let end = 0;
  let used = 0;
  for (const character of text) {
    used += encoder.encode(JSON.stringify(character)).length - 2;
    if (used > bytes || end + character.length > chars) break;
    end += character.length;
  }
  return text.slice(0, end);
}

function messageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return String(error);
}

/** Hides the token of an emailed link, such as a sign-in link, which opens an account for whoever reads it in the logs. */
function withoutToken(url: string): string {
  return url.replace(/([?&]token=)[^&#]*/g, '$1redacted');
}

/** Describes a browser error for the server log, cut to what /api/client-errors accepts so that no report is refused. */
export function clientErrorReport({ requestId, kind, status, url, routeId, error }: Caught): ClientErrorReport {
  const stack = error instanceof Error ? error.stack : undefined;
  return {
    requestId,
    kind,
    status,
    url: fit(withoutToken(url), clientErrorLimits.url),
    routeId: routeId === null ? null : fit(routeId, clientErrorLimits.routeId),
    message: fit(messageOf(error), clientErrorLimits.message),
    stack: stack === undefined ? undefined : fit(stack, clientErrorLimits.stack)
  };
}
