import { fail, type ActionFailure } from '@sveltejs/kit';
import { z } from 'zod';

export type FieldErrors = Record<string, string>;

export type FormResult<T> = { ok: true; data: T } | { ok: false; failure: ActionFailure<{ errors: FieldErrors; values: Record<string, string> }> };

/**
 * Reads a form post against a schema. On bad input it returns a 400 failure naming each bad field and echoing what was
 * typed, except fields named in `secret`, such as passwords, which are never sent back.
 */
// Stryker disable next-line ArrayDeclaration: no form has a field named like the mutant's entry, so that default is equivalent.
export async function readForm<T extends z.ZodObject>(request: Request, schema: T, secret: readonly string[] = []): Promise<FormResult<z.infer<T>>> {
  const form = await request.formData();
  const values: Record<string, string> = {};
  for (const key of Object.keys(schema.shape)) {
    const value = form.get(key);
    values[key] = typeof value === 'string' ? value : '';
  }
  const result = schema.safeParse(values);
  if (result.success) return { ok: true, data: result.data };
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) errors[String(issue.path[0])] ??= issue.message;
  for (const key of secret) delete values[key];
  return { ok: false, failure: fail(400, { errors, values }) };
}

/** A failure with one message for one field, keeping the non-secret values typed. */
export function fieldError(status: number, field: string, message: string, values: Record<string, string> = {}) {
  return fail(status, { errors: { [field]: message } as FieldErrors, values });
}

/** A failure with one message for the whole form, keeping the non-secret values typed. */
export function formError(status: number, message: string, values: Record<string, string> = {}) {
  return fieldError(status, 'form', message, values);
}
