<script lang="ts">
  import { submitting } from '#lib/forms.js';
  import type { LeadStatus } from '#lib/map.js';

  /** The buttons that move a business to the lists it is not on. */
  let { lead, action, busy = $bindable() }: { lead: { id: string; name: string; status: LeadStatus }; action: string; busy: boolean } = $props();

  const BUTTONS: { status: LeadStatus; label: string }[] = [
    { status: 'contacted', label: 'Mark contacted' },
    { status: 'hidden', label: 'Hide' },
    { status: 'new', label: 'Move back to New' }
  ];
</script>

{#each BUTTONS.filter(({ status }) => status !== lead.status) as { status, label } (status)}
  <form method="POST" {action} {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="business" value={lead.id} />
    <input type="hidden" name="status" value={status} />
    <button disabled={busy} aria-label="{label}: {lead.name}">{label}</button>
  </form>
{/each}
