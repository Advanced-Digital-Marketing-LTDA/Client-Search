import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';

/** The parts of a SvelteKit RequestEvent that this app's hooks and handlers read, built from a real Request. */
export function requestEvent(request: Request, routeId: string | null, locals: Partial<App.Locals> = {}): RequestEvent {
  return { request, url: new URL(request.url), route: { id: routeId }, locals, params: {}, setHeaders: () => {} } as unknown as RequestEvent;
}

export function localsFor(logger: Logger, requestId = '00000000-0000-4000-8000-000000000000'): App.Locals {
  return { requestId, log: logger.child({ requestId }) };
}
