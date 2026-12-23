import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { httpError } from './http-error.js';

/** The record id in the path. One that is not a UUID can name no record, so it is a 404 like an unknown one. */
export function pathId(event: Pick<RequestEvent, 'params' | 'locals'>): string {
  const id = z.uuid().safeParse(event.params.id);
  if (!id.success) httpError(event.locals, 404, 'Not Found');
  return id.data;
}
