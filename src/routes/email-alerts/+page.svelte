<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  const sender = $derived(data.sender);
  /** What the page says for each kind of sender. */
  const TEXTS = {
    search: { title: 'Pause email alerts', only: 'Pause only the emails from', act: 'Pause emails from', about: (name: string) => `Your search “${name}” will stop emailing you its finds until you resume its emails. It keeps running.` },
    client: { title: 'Stop the emails of a client', only: 'Stop only the emails for', act: 'Stop emails for', about: (name: string) => `ClientSearch will no longer email you the sales tasks of “${name}”. They stay in the app, where you can turn the emails on again.` },
    watch: { title: 'Stop the emails of a map search', only: 'Stop only the emails from', act: 'Stop emails from', about: (name: string) => `ClientSearch will no longer email you the new listings of “${name}”. They stay in the app, where you can turn the emails on again.` }
  };
  const texts = $derived(TEXTS[sender?.kind ?? 'search']);
  const title = $derived(data.stop ? 'Unsubscribe from email alerts' : texts.title);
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
      <p>ClientSearch will email you no more finds or new listings, from any search or watched map search, or for any client. Your searches and watches keep running, and each client still gets its daily tasks in the app.</p>
      {@render act('stop', 'Turn off all email alerts')}
      {#if sender.on && !sender.paused}<p><a href="/email-alerts?{choice('pause')}">{texts.only} “{sender.name}”</a></p>{/if}
    {:else if sender.anyOn}
      {#if sender.on && !sender.paused}
        <p>{texts.about(sender.name)}</p>
        {@render act('pause', `${texts.act} “${sender.name}”`)}
      {/if}
      <p><a href="/email-alerts?{choice('stop')}">Unsubscribe from all email alerts</a></p>
    {/if}
  {/if}
  <p><a href="/app/searches">Choose what each search emails you</a>, <a href="/app/clients">what each client does</a> or <a href="/app/map/new">what each watched map search does</a></p>
</main>
