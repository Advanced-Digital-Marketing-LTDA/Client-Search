<script lang="ts">
  import { focused } from '#lib/focus.js';
  import type { LeadStatus } from '#lib/map.js';

  /** What marking a business did, or why it did not. */
  let { form }: { form: { errors?: Record<string, string>; marked?: LeadStatus } | null } = $props();
  const MARKED: Record<LeadStatus, string> = { new: 'Back on the New list.', contacted: 'Marked as contacted.', hidden: 'Hidden. It is in the Hidden list.' };
</script>

{#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.business ?? form.errors.status}</p>{/if}
<!-- The pressed button goes with its business, so the message takes the focus, each time anew. -->
{#key form}{#if form?.marked}<p class="success" role="status" tabindex="-1" {@attach focused}>{MARKED[form.marked]}</p>{/if}{/key}
