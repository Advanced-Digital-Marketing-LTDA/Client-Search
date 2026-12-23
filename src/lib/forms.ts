import { enhance, type SubmitFunction } from '$app/forms';
import { fromAction } from 'svelte/attachments';

/**
 * Enhances a form as an attachment, calling `busy` with true while it submits and false when the page has updated,
 * so its button can show progress and refuse a second submit. A form that `keeps` what was typed is not emptied after
 * it succeeds.
 */
export function submitting(busy: (on: boolean) => void, keeps = false) {
  const submit: SubmitFunction<Record<string, unknown> | undefined, Record<string, unknown> | undefined> = () => {
    busy(true);
    return async ({ update }) => {
      try {
        await update({ reset: !keeps });
      } finally {
        busy(false);
      }
    };
  };
  return fromAction(enhance, () => submit);
}
