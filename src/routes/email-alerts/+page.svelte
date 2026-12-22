<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  const title = $derived(data.stop ? 'Unsubscribe from email alerts' : 'Pause email alerts');
  /** The page of a choice for this link, which the answer to its form needs in its address too. */
  const choice = (action: 'pause' | 'stop') => new URLSearchParams({ token: data.token, do: action });
</script>

{#snippet act(action: 'pause' | 'stop', label: string)}
  <form method="POST" action="?/{action}&{choice(action)}" {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="token" value={data.token} />
    <button class="primary" disabled={busy}>{label}</button>
  </form>
{/snippet}

<svelte:head><title>{title} · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>{title}</h1>
  {#if form?.errors}
    <p class="error" role="alert">{form.errors.form ?? form.errors.token}</p>
  {:else if !data.search}
    <p class="error" role="alert">{data.noSuchLink}</p>
  {/if}
  {#if data.search}
    {#if !data.search.on}
      <p class="success" role="status">“{data.search.name}” sends you no emails.{data.search.anyOn ? '' : ' All your email alerts are off.'}</p>
    {:else if data.search.paused && !data.stop}
      <p class="success" role="status">Emails from “{data.search.name}” are paused.</p>
    {/if}
    {#if data.stop && data.search.anyOn}
      <p>ClientSearch will email you no more finds, from any of your searches. Your searches keep running.</p>
      {@render act('stop', 'Turn off all email alerts')}
      {#if data.search.on && !data.search.paused}<p><a href="/email-alerts?{choice('pause')}">Pause only the emails from “{data.search.name}”</a></p>{/if}
    {:else if data.search.anyOn}
      {#if data.search.on && !data.search.paused}
        <p>Your search “{data.search.name}” will stop emailing you its finds until you resume its emails. It keeps running.</p>
        {@render act('pause', `Pause emails from “${data.search.name}”`)}
      {/if}
      <p><a href="/email-alerts?{choice('stop')}">Unsubscribe from all email alerts</a></p>
    {/if}
  {/if}
  <p><a href="/app/searches">Choose what each search emails you</a></p>
</main>
