<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  const sender = $derived(data.sender);
  const title = $derived(data.stop ? 'Unsubscribe from email alerts' : sender?.client ? 'Stop the emails of a client' : 'Pause email alerts');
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
  {:else if !sender}
    <p class="error" role="alert">{data.noSuchLink}</p>
  {/if}
  {#if sender}
    {#if !sender.on}
      <p class="success" role="status">“{sender.name}” sends you no emails.{sender.anyOn ? '' : ' All your email alerts are off.'}</p>
    {:else if sender.paused && !data.stop}
      <p class="success" role="status">Emails from “{sender.name}” are paused.</p>
    {/if}
    {#if data.stop && sender.anyOn}
      <p>ClientSearch will email you no more finds, from any of your searches or for any client. Your searches keep running, and each client still gets its daily tasks in the app.</p>
      {@render act('stop', 'Turn off all email alerts')}
      {#if sender.on && !sender.paused}<p><a href="/email-alerts?{choice('pause')}">{sender.client ? 'Stop only the emails for' : 'Pause only the emails from'} “{sender.name}”</a></p>{/if}
    {:else if sender.anyOn}
      {#if sender.on && !sender.paused}
        {#if sender.client}
          <p>ClientSearch will no longer email you the sales tasks of “{sender.name}”. They stay in the app, where you can turn the emails on again.</p>
          {@render act('pause', `Stop emails for “${sender.name}”`)}
        {:else}
          <p>Your search “{sender.name}” will stop emailing you its finds until you resume its emails. It keeps running.</p>
          {@render act('pause', `Pause emails from “${sender.name}”`)}
        {/if}
      {/if}
      <p><a href="/email-alerts?{choice('stop')}">Unsubscribe from all email alerts</a></p>
    {/if}
  {/if}
  <p><a href="/app/searches">Choose what each search emails you</a> or <a href="/app/clients">what each client does</a></p>
</main>
