/** The address of a page of the app, without its origin, from the parts of its path and its query. */
export function addressOf(parts: readonly string[], query: Record<string, string> = {}): string {
  // Only its path and query are used, so the page's own origin stands.
  const url = new URL(parts.map(encodeURIComponent).join('/'), 'https://clientsearch.invalid');
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return `${url.pathname}${url.search}`;
}
