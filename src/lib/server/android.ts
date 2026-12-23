import type { WebEnv } from './env.js';

/** The Android app of this server, which opens its web app: who signs it, and where it is downloaded, once it is. */
export interface AndroidApp {
  packageName: string;
  /** The SHA-256 fingerprint of the certificate it is signed with. */
  certificate: string;
  download: string | null;
}

/** The name Android knows this server's app by: its host backwards, so no two servers' apps share one, in the letters, digits and underscores Android takes. A part that starts with a digit gets a capital N in front, which no host has. */
export function packageNameOf(origin: string): string {
  const parts = new URL(origin).hostname.split('.').reverse();
  return [...parts.map(part => part.replaceAll(/[^a-z0-9]/g, '_').replace(/^(?![a-z])/, 'N')), 'clientsearch'].join('.');
}

/** This server's Android app, or null when none is set up. */
export function androidAppOf({ ORIGIN, ANDROID_CERT_SHA256: certificate, ANDROID_APP_URL: download }: Pick<WebEnv, 'ORIGIN' | 'ANDROID_CERT_SHA256' | 'ANDROID_APP_URL'>): AndroidApp | null {
  return certificate === undefined ? null : { packageName: packageNameOf(ORIGIN), certificate, download: download ?? null };
}
