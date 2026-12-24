import { z } from 'zod';
import { clientErrorLimits } from './client-error-limits.js';

/** A browser error report, as sent by hooks.client.ts and checked by /api/client-errors. */
export const clientErrorSchema = z.strictObject({
  requestId: z.uuid(),
  kind: z.enum(['app', 'framework', 'unknown']),
  status: z.int().min(100).max(599).optional(),
  url: z.string().max(clientErrorLimits.url.chars),
  routeId: z.string().max(clientErrorLimits.routeId.chars).nullable(),
  message: z.string().max(clientErrorLimits.message.chars),
  stack: z.string().max(clientErrorLimits.stack.chars).optional()
});

export type ClientErrorReport = z.infer<typeof clientErrorSchema>;
