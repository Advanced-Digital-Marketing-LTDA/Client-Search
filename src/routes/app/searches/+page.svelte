<script lang="ts">
  import CreditWait from '#lib/components/CreditWait.svelte';
  import MissingKeys from '#lib/components/MissingKeys.svelte';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  let deleting = $state('');
  const day = (time: Date) => time.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
  /** The search whose deletion was called off last, whose button takes the focus back. */
  let kept = $state('');
  const credits = (value: number) => Math.round(value).toLocaleString('en');
</script>

{#snippet act(action: 'pause' | 'resume' | 'pauseEmails' | 'resumeEmails' | 'delete', label: string, search: string, danger = false)}
  <form method="POST" action="?/{action}" {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="search" value={search} />
    <button class={{ danger }} disabled={busy}>{label}</button>
  </form>
{/snippet}

<svelte:head><title>Your searches · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>Your searches</h1>
    <a class="button primary" href="/app/searches/new">New search</a>
  </header>
  {#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.search}</p>{/if}
  {#if data.searches.length > 0}<CreditWait wait={data.wait} />{/if}
  {#each data.searches as search (search.id)}
    <section class="card stack" aria-labelledby="search-{search.id}">
      <h2 id="search-{search.id}">{search.name}</h2>
      {#if search.offer}<p>{search.offer}</p>{/if}
      <p class="muted">
        {search.paused ? 'Paused.' : search.freeOnly ? 'Free platforms only.' : `${search.frequency}.`}
        {search.phrases} {search.phrases === 1 ? 'phrase' : 'phrases'}{search.rotates ? ', one each run' : ''}{#if search.estimate}, about {credits(search.estimate.credits)} credits a month{search.estimate.perPost > 0 ? `, plus ${search.estimate.perPost} for each X post read` : ''}{search.paused ? ', when it runs' : ''}{/if}.
      </p>
      {#if search.slowed && !search.paused}<p class="muted">Found nothing new lately, so it waits {search.slowed} between runs until it does.</p>{/if}
      {#if search.subreddits.length > 0}<p class="muted">Found good posts in {search.subreddits.map(({ name }) => `r/${name}`).join(', ')}. <a href="/app/searches/{search.id}#subreddits">Search {search.subreddits.length === 1 ? 'it' : 'them'} on {search.subreddits.length === 1 ? 'its' : 'their'} own for {search.name}</a></p>{/if}
      <MissingKeys names={search.keyless} />
      {#if search.client}<p class="muted">Finds the <a href="/app/clients">sales tasks</a> of {search.client}.</p>{/if}
      {#if search.notifies}<p class="muted">Notifies your <a href="/settings/notifications">devices</a> of new finds.</p>{/if}
      {#if search.emails}<p class="muted">{search.emailsPaused ? `Emails paused. They came ${search.emails}.` : `Emails new finds ${search.emails}.`}</p>{/if}
      {#if search.emailFailedAt}<p class="error">An email of finds may not have reached you on {day(search.emailFailedAt)}. <a href="/app?search={search.id}">See the finds of {search.name}</a>.</p>{/if}
      <div class="bar actions">
        <a class="button" href="/app/searches/{search.id}">Edit {search.name}</a>
        {#if search.paused}{@render act('resume', `Resume ${search.name}`, search.id)}{:else}{@render act('pause', `Pause ${search.name}`, search.id)}{/if}
        {#if search.emails}{#if search.emailsPaused}{@render act('resumeEmails', `Resume emails of ${search.name}`, search.id)}{:else}{@render act('pauseEmails', `Pause emails of ${search.name}`, search.id)}{/if}{/if}
        {#if deleting === search.id}
          <p tabindex="-1" {@attach focused}>Delete it? Its finds stay.</p>
          {@render act('delete', `Yes, delete ${search.name}`, search.id, true)}
          <button onclick={() => ([deleting, kept] = ['', search.id])}>Keep {search.name}</button>
        {:else}
          <button class="danger" {@attach kept === search.id && focused} onclick={() => (deleting = search.id)}>Delete {search.name}</button>
        {/if}
      </div>
    </section>
  {:else}
    <p>No searches yet. <a href="/app/searches/new">Build your first one</a> from a sentence about what you sell.</p>
  {/each}
</main>

<style>
  .actions { justify-content: flex-start; }
  .actions p { margin: 0; }
  .button { overflow-wrap: anywhere; }
</style>
