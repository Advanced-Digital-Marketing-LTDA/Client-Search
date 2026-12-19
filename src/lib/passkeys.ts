import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { readJsonAnswer } from './passkey-answers.js';

/** Posts JSON to the app and returns its JSON answer. */
async function postJson<T>(path: string, body: unknown = {}): Promise<T> {
  return readJsonAnswer<T>(await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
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
