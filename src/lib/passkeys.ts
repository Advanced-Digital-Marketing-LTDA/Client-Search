import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

/** Posts JSON to the app and returns the JSON answer; any other answer throws with the server's message or its status. */
async function postJson<T>(path: string, body: unknown = {}): Promise<T> {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error(`The server answered ${response.status} without JSON. Reload the page and try again.`);
  const answer = (await response.json()) as T & { message?: string };
  if (!response.ok) throw new Error(answer.message ?? `The server answered ${response.status}`);
  return answer;
}

/** A message for a person when a passkey prompt fails in the browser or on the server. */
export function passkeyErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'NotAllowedError') return 'The passkey prompt was closed or timed out. Try again.';
  return error instanceof Error ? error.message : String(error);
}

export async function addPasskey(name: string): Promise<void> {
  const optionsJSON = await postJson<Parameters<typeof startRegistration>[0]['optionsJSON']>('/api/passkeys/registration/options');
  const response = await startRegistration({ optionsJSON });
  await postJson('/api/passkeys/registration', { name, response });
}

/** Signs in with a passkey as the second factor and returns where to go next. */
export async function passkeySecondFactor(next: string): Promise<string> {
  const optionsJSON = await postJson<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/passkeys/authentication/options');
  const response = await startAuthentication({ optionsJSON });
  return (await postJson<{ location: string }>('/api/passkeys/authentication', { response, next })).location;
}
