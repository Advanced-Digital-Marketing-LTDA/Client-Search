import { enhance, type SubmitFunction } from '$app/forms';
import { fromAction } from 'svelte/attachments';

/**
 * Enhances a form as an attachment, calling `busy` with true while it submits and false when the page has updated,
 * so its button can show progress and refuse a second submit. A form that gives `broke` keeps what was typed: it is
 * not emptied after it succeeds, and an error goes to `broke`, for the form to show, instead of replacing the page. It
 * is called with null as each submit starts.
 */
export function submitting(busy: (on: boolean) => void, broke?: (error: App.Error | null) => void) {
  const submit: SubmitFunction<Record<string, unknown> | undefined, Record<string, unknown> | undefined> = () => {
    busy(true);
    broke?.(null);
    return async ({ result, update }) => {
      try {
        if (broke && result.type === 'error') broke(result.error);
        else await update({ reset: !broke });
      } finally {
        busy(false);
      }
    };
  };
  return fromAction(enhance, () => submit);
}
