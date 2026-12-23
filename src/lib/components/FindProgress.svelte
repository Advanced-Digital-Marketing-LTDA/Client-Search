<script lang="ts">
  import { untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { dollars, STATUS_NAMES } from '#lib/finds.js';
  import type { FindStatus } from '#lib/server/finds.js';

  interface Props {
    find: { status: FindStatus; notes: string | null; valueWonCents: number | null };
    /** What a refused save typed, when the page itself was loaded with the refusal. */
    typed: Record<string, string> | undefined;
    errors: Record<string, string>;
    busy: boolean;
    submitted: Attachment<HTMLFormElement>;
  }
  let { find, typed, errors, busy, submitted }: Props = $props();

  // Read once, so nothing else on the page that saves takes away what the user is typing here.
  let fields = $state(untrack(() => ({ status: undefined as string | undefined, notes: find.notes ?? '', value: find.valueWonCents === null ? '' : dollars(find.valueWonCents), ...typed })));
  // Follows the find until the user picks one, since marking it done can change where it stands.
  const status = () => fields.status ?? find.status;
  const described = (name: string) => ({ 'aria-invalid': errors[name] ? ('true' as const) : undefined, 'aria-describedby': errors[name] ? `${name}-error` : undefined });
</script>

{#snippet problem(name: string)}
  {#if errors[name]}<p class="error" id="{name}-error" role="alert">{errors[name]}</p>{/if}
{/snippet}

<form method="POST" action="?/mark" class="card stack" {@attach submitted}>
  <h2>Your progress</h2>
  <label>
    Where it stands
    <select name="status" bind:value={status, picked => (fields.status = picked)} {...described('status')}>
      <!-- A find is marked done instead now; one marked as contacted before keeps that until it is changed. -->
      {#each [...(find.status === 'contacted' ? (['contacted'] as const) : []), 'opened', 'won', 'lost', 'hidden'] as const as status (status)}<option value={status}>{STATUS_NAMES[status]}</option>{/each}
    </select>
  </label>
  {@render problem('status')}
  <label>Notes (optional)<textarea name="notes" rows="4" maxlength="5000" bind:value={fields.notes} {...described('notes')}></textarea></label>
  {@render problem('notes')}
  <label>Value won, in dollars (optional)<input name="value" inputmode="decimal" bind:value={fields.value} {...described('value')} /></label>
  {@render problem('value')}
  <button class="primary" disabled={busy}>Save your progress</button>
</form>

<style>
  p { margin: 0; }
  textarea { resize: vertical; }
</style>
