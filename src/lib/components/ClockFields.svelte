<script lang="ts">
  import { browser } from '$app/env';

  /** An hour and the time zone it is in, which starts as the browser's until the user picks one. */
  let { names, hours, timeZones, hour = $bindable(), timeZone = $bindable(), errors }: { names: { hour: string; timeZone: string }; hours: readonly string[]; timeZones: readonly string[]; hour: string; timeZone: string; errors: Record<string, string> } = $props();
  const zone = $derived(timeZone || (browser ? Intl.DateTimeFormat().resolvedOptions().timeZone : ''));
  // A browser may name its time zone by an older name than the server lists.
  const listed = $derived(zone === '' || timeZones.includes(zone) ? timeZones : [zone, ...timeZones]);
  const describedBy = (field: string) => (errors[field] ? `${field}-error` : undefined);
</script>

<label>Hour
  <select name={names.hour} bind:value={hour} aria-describedby={describedBy(names.hour)}>{#each hours as text, at (text)}<option value={String(at)}>{text}</option>{/each}</select>
</label>
{#if errors[names.hour]}<p class="error" id="{names.hour}-error">{errors[names.hour]}</p>{/if}
<label>Time zone
  <select name={names.timeZone} bind:value={() => zone, value => (timeZone = value)} aria-describedby={describedBy(names.timeZone)}>{#each listed as each (each)}<option value={each}>{each.replaceAll('_', ' ')}</option>{/each}</select>
</label>
{#if errors[names.timeZone]}<p class="error" id="{names.timeZone}-error">{errors[names.timeZone]}</p>{/if}
