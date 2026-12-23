/** Why a browser cannot show notifications: it has to run from the Home Screen first, or it never can. */
export type NoPush = 'home-screen' | 'unsupported';

/** What this browser lacks for notifications, or null when it can show them. iPhones and iPads show them only for apps on their Home Screen. */
export function missingForPush({ userAgent, touchPoints, hasPush }: { userAgent: string; touchPoints: number; hasPush: boolean }): NoPush | null {
  if (hasPush) return null;
  // An iPad calls itself a Mac, which has no touch screen.
  return /iPhone|iPad/.test(userAgent) || (userAgent.includes('Mac OS X') && touchPoints > 1) ? 'home-screen' : 'unsupported';
}

/** Whether a subscription was made with this public key of the app. A push service refuses what is sent to one made with another. */
export function madeWith(publicKey: string, subscribedKey: ArrayBuffer | null): boolean {
  if (!subscribedKey) return false;
  return btoa(String.fromCodePoint(...new Uint8Array(subscribedKey))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') === publicKey;
}
