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

const CUT = ' [cut]';

/** The start of a text that fits both limits once it is written as JSON, never cut through a character. */
function startOf(text: string, chars: number, bytes: number): string {
  let end = 0;
  let used = 0;
  for (const character of text) {
    used += encoder.encode(JSON.stringify(character)).length - 2;
    if (used > bytes || end + character.length > chars) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** The text itself when it fits, or else as much of its start as fits with a mark that the rest was cut. */
function fit(text: string, { chars, bytes }: { chars: number; bytes: number }): string {
  return startOf(text, chars, bytes) === text ? text : startOf(text, chars - CUT.length, bytes - CUT.length) + CUT;
}

function messageOf(error: unknown): string {
  try {
    return String(typeof error === 'object' && error !== null && 'message' in error ? error.message : error);
  } catch {
    // Such as an object without a prototype. The report still goes out and says what was thrown.
    return `A thrown ${typeof error} that cannot be read as text`;
  }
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

/**
 * Sends each different error once, up to a limit, then one last report that the rest are left out. An error that repeats,
 * such as in a timer or a browser extension, would otherwise use up the visitor's rate limit and crowd out other reports.
 */
export function limitReports(send: (report: ClientErrorReport) => void, limit: number): (report: ClientErrorReport) => void {
  const seen = new Set<string>();
  return report => {
    const key = JSON.stringify([report.message, report.stack]);
    if (seen.size > limit || seen.has(key)) return;
    seen.add(key);
    send(seen.size > limit ? { ...report, message: `More than ${limit} different uncaught errors on this page; the rest are only in the browser console`, stack: undefined } : report);
  };
}
