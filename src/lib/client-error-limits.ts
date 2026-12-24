/** The largest browser error report the server reads. */
export const CLIENT_ERROR_MAX_BYTES = 16_384;

/** The most characters of each text the server accepts, and the bytes of JSON the browser may spend on it. Together with the other fields the bytes stay under CLIENT_ERROR_MAX_BYTES. */
export const clientErrorLimits = {
  url: { chars: 2000, bytes: 2400 },
  routeId: { chars: 200, bytes: 400 },
  message: { chars: 2000, bytes: 4000 },
  stack: { chars: 8000, bytes: 9000 }
};
