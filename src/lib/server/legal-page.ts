import { appServices } from './app.js';
import { LEGAL_VERSION } from './legal.js';

/** What the privacy and terms pages show: who runs this copy of ClientSearch and the version in force. */
export function legalPage() {
  return { legal: appServices().legal, version: LEGAL_VERSION };
}
