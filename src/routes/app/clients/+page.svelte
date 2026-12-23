<script lang="ts">
  import { resolve } from '$app/paths';
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  import { dayText } from '#lib/text.js';
  import { searchNames, tasksText } from '#lib/tasks.js';
  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  let deleting = $state('');
  /** The client whose deletion was called off last, whose button takes the focus back. */
  let kept = $state('');
  const listed = new Intl.ListFormat('en');
  const ways = (client: { notify: boolean; email: boolean }) => listed.format([...(client.notify ? ['on your devices and in Telegram'] : []), ...(client.email ? ['by email'] : [])]);
</script>

<svelte:head><title>Your clients · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>Your clients</h1>
    <a class="button primary" href="/app/clients/new">New client</a>
  </header>
  {#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.client}</p>{/if}
  <BrokenForm error={broken} />
  {#if form?.deleted && !broken}<p class="success" role="status">Deleted. Its searches keep running and send no alerts until you turn them on.</p>{/if}
  {#each data.clients as client (client.id)}
    <section class="card stack" aria-labelledby="client-{client.id}">
      <h2 id="client-{client.id}"><a href={resolve('/app/clients/[id]', { id: client.id })}>{client.name}</a></h2>
      <p>{client.tasksPerDay === 1 ? '1 sales task' : `${client.tasksPerDay} sales tasks`} a day at {client.at}. {ways(client) ? `They come ${ways(client)}.` : 'They are only in the app.'}</p>
      {#if client.notify && !data.reachable}<p class="error">No phone, computer or Telegram chat takes your notifications yet. <a href="/settings/notifications">Turn one on</a></p>{/if}
      {#if client.searches.length > 0}<p class="muted">From {searchNames(client.searches)}.</p>{:else}<p class="error">No search finds its tasks yet. <a href="/app/searches/new?client={client.id}">Build one for {client.name}</a></p>{/if}
      {#if client.last}<p class="muted">{dayText(client.last.day)}: {tasksText(client.last)}</p>{/if}
      {#if client.emailFailedAt}<p class="error">An email of its tasks may not have reached you on {dayText(client.emailFailedAt.toISOString().slice(0, 10))}.</p>{/if}
      <div class="bar actions">
        <a class="button" href={resolve('/app/clients/[id]', { id: client.id })}>See tasks of {client.name}</a>
        <a class="button" href={resolve('/app/clients/[id]/edit', { id: client.id })}>Edit {client.name}</a>
        {#if deleting === client.id}
          <p tabindex="-1" {@attach focused}>Delete it with its tasks and reports? Links you shared to them stop working. Its searches and finds stay.</p>
          <form method="POST" action="?/delete" {@attach submitting(on => (busy = on), error => (broken = error))}>
            <input type="hidden" name="client" value={client.id} />
            <button class="danger" disabled={busy}>Yes, delete {client.name}</button>
          </form>
          <button onclick={() => ([deleting, kept] = ['', client.id])}>Keep {client.name}</button>
        {:else}
          <button class="danger" {@attach kept === client.id && focused} onclick={() => (deleting = client.id)}>Delete {client.name}</button>
        {/if}
      </div>
    </section>
  {:else}
    <p>No clients yet. <a href="/app/clients/new">Add your first one</a> to get a set number of sales tasks a day, picked from the best finds of its searches.</p>
  {/each}
</main>

<style>
  .actions { justify-content: flex-start; }
  .actions p { margin: 0; }
  h2, .button { overflow-wrap: anywhere; }
</style>
