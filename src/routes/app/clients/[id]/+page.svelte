<script lang="ts">
  import { resolve } from '$app/paths';
  import { addressOf } from '#lib/address.js';
  import ClientWarnings from '#lib/components/ClientWarnings.svelte';
  import CreditWait from '#lib/components/CreditWait.svelte';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import { actionsText } from '#lib/reports.js';
  import { dayText, monthText } from '#lib/text.js';
  import { salesTasks, searchNames, tasksText } from '#lib/tasks.js';
  let { data } = $props();
  const client = $derived(data.client);
  const next = $derived(client.nextAt.toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: client.timeZone }));
</script>

<svelte:head><title>{client.name} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/clients">Back to your clients</a></p>
  <header class="bar">
    <h1>{client.name}</h1>
    <a class="button" href={resolve('/app/clients/[id]/edit', { id: client.id })}>Edit {client.name}</a>
  </header>
  <p>{salesTasks(client.tasksPerDay)} a day at {client.at}. Next: {next}.</p>
  <ClientWarnings {client} reachable={data.reachable} />
  {#if client.searches.length === 0}
    <p class="card">No search finds tasks for {client.name} yet. <a href={addressOf(['app', 'searches', 'new'], { client: client.id })}>Build one</a> or <a href={resolve('/app/clients/[id]/edit', { id: client.id })}>pick from those you have</a>.</p>
  {:else}
    <p class="muted">From {searchNames(client.searches)}.</p>
    <CreditWait wait={data.wait} />
  {/if}
  <section aria-labelledby="reports">
    <h2 id="reports">Monthly reports</h2>
    {#if data.months.length > 0}
      <ul>
        {#each data.months as { month, done, final } (month)}<li><a href={resolve('/app/clients/[id]/reports/[month]', { id: client.id, month })}>{monthText(month)}</a>: {actionsText(done)}{final ? '' : ' so far'}</li>{/each}
      </ul>
    {:else}
      <p class="muted">Mark what you do for {client.name} as done, and each month’s report shows here.</p>
    {/if}
  </section>
  {#each data.days as day (day.day)}
    <section aria-labelledby="day-{day.day}">
      <h2 id="day-{day.day}">{dayText(day.day)}</h2>
      <p class="muted">{tasksText(day)}{#if day.tasks.length < day.picked} The posts of {day.picked - day.tasks.length} are not kept any more.{/if}</p>
      <ol class="tasks">
        {#each day.tasks as task (task.id)}
          <li class="card">
            <h3><a href={resolve('/app/finds/[id]', { id: task.id })} data-sveltekit-preload-data="off">{task.title ?? task.summary}</a></h3>
            <FindFacts find={task} now={data.now} />
            <p class="actions">
              <a class="button" href={task.url} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open post on {task.site}: {task.title ?? task.summary}">Open post on {task.site}</a>
              {#if !task.done}<a class="button" href="{resolve('/app/finds/[id]', { id: task.id })}#done" data-sveltekit-preload-data="off" aria-label="Mark done {task.title ?? task.summary}">Mark done</a>{/if}
            </p>
          </li>
        {/each}
      </ol>
    </section>
  {:else}
    <p>No tasks yet. The first are picked at the time above.</p>
  {/each}
</main>

<style>
  h1, h3 { overflow-wrap: anywhere; }
  h2 { margin-bottom: .25rem; }
  .tasks { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .tasks li { display: grid; gap: .5rem; min-width: 0; }
  .tasks h3 { margin: 0; font-size: 1.1rem; }
  .tasks p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
</style>
