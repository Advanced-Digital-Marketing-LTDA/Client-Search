import { enhance, type SubmitFunction } from '$app/forms';
import { fromAction } from 'svelte/attachments';

/**
 * Enhances a form as an attachment, calling `busy` with true while it submits and false when the page has updated,
 * so its button can show progress and refuse a second submit.
 */
export function submitting(busy: (on: boolean) => void) {
  const submit: SubmitFunction<Record<string, unknown> | undefined, Record<string, unknown> | undefined> = () => {
    busy(true);
    return async ({ update }) => {
      try {
        await update();
      } finally {
        busy(false);
      }
    };
  };
  return fromAction(enhance, () => submit);
}
