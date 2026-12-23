/** A fingerprint as keytool shows the one of a signing certificate. */
export const TEST_CERTIFICATE = Array.from({ length: 32 }, (_, index) => (index * 7).toString(16).toUpperCase().padStart(2, '0')).join(':');
