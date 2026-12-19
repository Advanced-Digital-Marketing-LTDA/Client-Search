import { error } from '@sveltejs/kit';

/** Throws a SvelteKit error whose message is shown to the visitor, tagged with the request id for support. */
export function httpError(locals: App.Locals, status: number, message: string): never {
  error(status, message, { requestId: locals.requestId });
}
