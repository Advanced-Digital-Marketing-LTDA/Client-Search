<script lang="ts">
  import BrokenForm from './BrokenForm.svelte';
  import ClockFields from './ClockFields.svelte';
  import RefusedFields from './RefusedFields.svelte';
  import { submitting } from '#lib/forms.js';
  import type { ClientForm, ClientValues } from '#lib/server/client-actions.js';

  let { shown, form, saveLabel }: { shown: ClientForm; form: { values: ClientValues; errors: Record<string, string> } | null; saveLabel: string } = $props();
  // What the server sent back, or the client as it is saved, until the user changes a field.
  const start = $derived(form?.values ?? shown.values);
  let name = $derived(start.name);
  let tasksPerDay = $derived(start.tasksPerDay);
  let hour = $derived(start.hour);
  let timeZone = $derived(start.timeZone);
  let notify = $derived(start.notify);
  let email = $derived(start.email);
  let searches = $derived(start.searches);
  const had = $derived(start.had);
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const errors: Record<string, string> = $derived(form?.errors ?? {});
  const describedBy = (field: string, ...others: string[]) => [...others, ...(errors[field] ? [`${field}-error`] : [])].join(' ') || undefined;
</script>

{#snippet errorOf(field: string)}
  {#if errors[field]}<p class="error" id="{field}-error">{errors[field]}</p>{/if}
{/snippet}

<form method="POST" class="builder" {@attach submitting(on => (busy = on), error => (broken = error))}>
  <fieldset class="card stack" disabled={busy}>
    <legend>1. Name the client</legend>
    <label>Client name <input name="name" bind:value={name} maxlength="100" required aria-invalid={errors.name ? 'true' : undefined} aria-describedby={describedBy('name')} /></label>
    {@render errorOf('name')}
  </fieldset>

  <fieldset class="card stack" disabled={busy} aria-describedby={describedBy('searches', 'searches-hint')}>
    <legend>2. Pick its searches</legend>
    <p class="muted" id="searches-hint">Its sales tasks are the best finds of these. A search you pick sends no alerts of its own, and one you clear sends none until you turn them on in its settings.</p>
    {#each had as id (id)}<input type="hidden" name="had" value={id} />{/each}
    {#each shown.searches as search (search.id)}
      <label class="choice"><input type="checkbox" name="searches" value={search.id} bind:group={searches} /> <span>{search.name}{#if search.otherClient}<span class="muted">, now for {search.otherClient}</span>{:else if search.alerts}<span class="muted">, now sends its own alerts</span>{/if}</span></label>
    {:else}
      <p>You have no searches yet. Save the client, then build one for it.</p>
    {/each}
    {@render errorOf('searches')}
  </fieldset>

  <fieldset class="card stack" disabled={busy}>
    <legend>3. Set its daily sales tasks</legend>
    <label>Sales tasks a day, from 1 to {shown.mostTasks} <input name="tasksPerDay" type="number" inputmode="numeric" min="1" max={shown.mostTasks} step="1" bind:value={() => tasksPerDay, value => (tasksPerDay = String(value ?? ''))} required aria-invalid={errors.tasksPerDay ? 'true' : undefined} aria-describedby={describedBy('tasksPerDay', 'tasksPerDay-hint')} /></label>
    <p class="muted" id="tasksPerDay-hint">Once a day, ClientSearch picks this many of the best new finds. The others stay in your inbox without an alert.</p>
    {@render errorOf('tasksPerDay')}
    <ClockFields names={{ hour: 'hour', timeZone: 'timeZone' }} hours={shown.hours} timeZones={shown.timeZones} bind:hour bind:timeZone {errors} />
    <label class="choice"><input type="checkbox" name="notify" bind:checked={notify} aria-describedby="notify-hint" /> Notify me</label>
    <p class="muted" id="notify-hint">Once a day, on each phone, computer and Telegram chat you turn on in <a href="/settings/notifications" target="_blank" rel="noopener noreferrer">Notifications</a>.</p>
    <label class="choice"><input type="checkbox" name="email" bind:checked={email} /> Email me the day’s tasks</label>
  </fieldset>

  <RefusedFields {errors} besides={[]} refused="The client was not saved" />
  <BrokenForm error={broken} />
  <div><button class="primary" disabled={busy}>{busy ? 'Saving…' : saveLabel}</button></div>
</form>
