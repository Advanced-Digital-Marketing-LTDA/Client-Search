/** Headers of every health check answer: plain text that no cache keeps, so a monitor always sees the current state. */
export const HEALTH_HEADERS = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } as const;

/** A health check answer for a route. */
export function healthAnswer(text: string, status: 200 | 503): Response {
  return new Response(`${text}\n`, { status, headers: HEALTH_HEADERS });
}
