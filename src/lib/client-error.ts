import { z } from 'zod';

/** A browser error report, as sent by hooks.client.ts and checked by /api/client-errors. */
export const clientErrorSchema = z.strictObject({
  requestId: z.uuid(),
  kind: z.enum(['app', 'framework', 'unknown']),
  status: z.int().min(100).max(599).optional(),
  // Only up to the path: the rest can hold the key of a sign-in or report link, which no log may keep.
  url: z.string().max(2000).transform(url => url.replace(/[?#].*/s, '')),
  routeId: z.string().max(200).nullable(),
  message: z.string().max(2000),
  stack: z.string().max(8000).optional()
});

export type ClientErrorReport = z.infer<typeof clientErrorSchema>;

export const CLIENT_ERROR_MAX_BYTES = 16_384;
