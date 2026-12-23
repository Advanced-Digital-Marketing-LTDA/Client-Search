import type { HandleClientError } from '@sveltejs/kit/hooks';
import type { ClientErrorReport } from '#lib/client-error.js';
import { clientErrorReport, limitReports } from '#lib/client-error-report.js';
import { statusOf } from '#lib/errors.js';

function send(report: ClientErrorReport): void {
  fetch('/api/client-errors', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report), keepalive: true })
    .then(response => {
      if (!response.ok) console.error('Client error report was refused', response.status, report);
    })
    .catch((sendError: unknown) => console.error('Client error report could not be sent', sendError, report));
}

/** Reports errors SvelteKit catches, such as in navigation and rendering, and shows the visitor a reference that matches the log line. */
export const handleError: HandleClientError = ({ kind, error, event }) => {
  const requestId = crypto.randomUUID();
  const status = statusOf(kind, error);
  console.error('Client error', { requestId, kind, status, error });
  send(clientErrorReport({ requestId, kind, status, url: event.url.href, routeId: event.route.id, error }));
  return kind === 'unknown' ? { message: 'Something went wrong', requestId } : { requestId };
};

const sendUncaught = limitReports(send, 10);

/** Reports an error nothing caught, such as in a click handler or timer, which SvelteKit never passes to handleError. The browser already prints it. */
function reportUncaught(error: unknown): void {
  sendUncaught(clientErrorReport({ requestId: crypto.randomUUID(), kind: 'unknown', status: undefined, url: location.href, routeId: null, error }));
}

window.addEventListener('error', event => {
  reportUncaught(event.error ?? event.message);
});
window.addEventListener('unhandledrejection', event => {
  reportUncaught(event.reason);
});
