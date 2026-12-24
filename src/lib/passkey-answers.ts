import { isJson } from './json-content.js';

/** Reads the app's JSON answer; any other answer throws with the server's message or its status. */
export async function readJsonAnswer<T>(response: Response): Promise<T> {
  if (!isJson(response.headers)) throw new Error(`The server answered ${response.status} without JSON. Reload the page and try again.`);
  const answer = (await response.json()) as T & { message?: string };
  if (!response.ok) throw new Error(answer.message ?? `The server answered ${response.status}`);
  return answer;
}

/** A message for a person when a passkey prompt fails in the browser or on the server. */
export function passkeyErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'NotAllowedError') return 'The passkey prompt was closed or timed out. Try again.';
  return error instanceof Error ? error.message : String(error);
}
