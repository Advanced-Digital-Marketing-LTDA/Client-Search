import { sha256Hex } from '../hash.js';

/** Query parameters that only track where a click came from; two links that differ only in these are the same post. */
const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'igshid', 'mc_cid', 'mc_eid', 'ref_src', 'ref_url', 'si']);

function tracks(name: string): boolean {
  return name.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(name.toLowerCase());
}

/**
 * The one form of a post's link that ClientSearch stores and hashes, so the same post found twice, or asked to be
 * removed, matches: https, no www., login, default port, fragment, lower-case percent escapes, trailing slash or tracking parameters, and the
 * remaining parameters in name order. Undefined for anything that is not an http or https link to a named host.
 */
export function normalizeUrl(value: string): string | undefined {
  // The parser drops surrounding spaces itself, and gives every http and https link a host.
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined;
  // As https, port 443 becomes the default and drops out, so http://host:443 and https://host match.
  url.protocol = 'https:';
  const host = url.hostname.replace(/^www\./, '') + (url.port === '' ? '' : `:${url.port}`);
  const params = new URLSearchParams([...url.searchParams].filter(([name]) => !tracks(name)));
  params.sort();
  const path = withoutTrailingSlashes(url.pathname).replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase()) || '/';
  const query = params.size > 0 ? `?${params}` : '';
  return `https://${host}${path}${query}`;
}

/** The hash stored for a normalized link, in finds, the expired list and the removal list. */
export function urlHash(normalized: string): string {
  return sha256Hex(normalized);
}

/** The path without its trailing slashes, found by scanning back, which a /\/+$/ regex would do in quadratic time. */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}
