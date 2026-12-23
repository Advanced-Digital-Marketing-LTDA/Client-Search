import { enhance, type SubmitFunction } from '$app/forms';
import { refreshAll } from '$app/navigation';
import { navigating } from '$app/state';
import { fromAction } from 'svelte/attachments';

/**
 * Enhances a form as an attachment, calling `busy` with true while it submits and false when the page has updated,
 * so its button can show progress and refuse a second submit. A form that gives `broke` keeps what was typed: it is
 * not emptied after it succeeds, and an error goes to `broke`, for the form to show, instead of replacing the page. It
 * is called with null as each submit starts. A user who has gone to another page meanwhile stays there when it
 * succeeds, is taken back to see why it was refused, and sees an error in place of the page they are on.
 */
export function submitting(busy: (on: boolean) => void, broke?: (error: App.Error | null) => void) {
  const submit: SubmitFunction<Record<string, unknown> | undefined, Record<string, unknown> | undefined> = () => {
    const from = location.href;
    busy(true);
    broke?.(null);
    return async ({ result, update }) => {
      try {
        // A page on its way may show what was there before the change, so it is loaded again once it is open.
        if (navigating.complete) await Promise.allSettled([navigating.complete]);
        const moved = location.href !== from;
        if (broke && result.type === 'error' && !moved) broke(result.error);
        else if (result.type === 'success' && moved) await refreshAll();
        else await update({ reset: !broke });
      } finally {
        busy(false);
      }
    };
  };
  return fromAction(enhance, () => submit);
}
