import type { HandleClientError } from '@sveltejs/kit/hooks';
import type { ClientErrorReport } from '#lib/client-error.js';
import { statusOf } from '#lib/errors.js';

function send(report: ClientErrorReport): void {
  fetch('/api/client-errors', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report), keepalive: true })
    .then(response => {
      if (!response.ok) console.error('Client error report was refused', response.status, report);
    })
    .catch((sendError: unknown) => console.error('Client error report could not be sent', sendError, report));
}

/** Reports every browser error to the server log, and shows the visitor a reference that matches the log line. */
export const handleError: HandleClientError = ({ kind, error, event }) => {
  const requestId = crypto.randomUUID();
  const status = statusOf(kind, error);
  console.error('Client error', { requestId, kind, status, error });
  const err = error instanceof Error ? error : undefined;
  const message = err?.message ?? (typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error));
  send({ requestId, kind, status, url: event.url.href.slice(0, 2000), routeId: event.route.id, message: message.slice(0, 2000), stack: err?.stack?.slice(0, 8000) });
  return kind === 'unknown' ? { message: 'Something went wrong', requestId } : { requestId };
};
