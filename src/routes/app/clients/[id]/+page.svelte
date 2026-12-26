<script lang="ts">
  import { resolve } from '$app/paths';
  import { addressOf } from '#lib/address.js';
  import ClientWarnings from '#lib/components/ClientWarnings.svelte';
  import CreditWait from '#lib/components/CreditWait.svelte';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import PostLink from '#lib/components/PostLink.svelte';
  import { doneText } from '#lib/reports.js';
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
        {#each data.months as { month, sales, ordinary, final } (month)}<li><a href={resolve('/app/clients/[id]/reports/[month]', { id: client.id, month })}>{monthText(month)}</a>: {doneText({ sales, ordinary })}{final ? '' : ' so far'}</li>{/each}
      </ul>
    {:else}
      <p class="muted">Mark what you do for {client.name} as done, and each month’s report shows here.</p>
    {/if}
  </section>
  {#if data.first.length > 0}
    <section aria-labelledby="first">
      <h2 id="first">Take part first</h2>
      <p class="muted">Stealth mode keeps the sales tasks in these communities locked until you have done this.</p>
      {#each data.first as platform (platform.key)}
        <section class="card stack" aria-labelledby="first-{platform.key}">
          <h3 id="first-{platform.key}">{platform.name}</h3>
          <p>{platform.ordinary} of {platform.ratio} ordinary interactions done.</p>
          {#if platform.posts.length > 0}
            <ul>
              {#each platform.posts as post (post.id)}<li><a href={post.url} target="_blank" rel="noopener noreferrer nofollow">{post.title ?? post.summary}</a>{post.community === platform.name ? '' : ` in ${post.community}`}</li>{/each}
            </ul>
          {/if}
          {#if platform.posts.length < platform.left}<p class="muted">{platform.posts.length === 0 && platform.more.every(({ topic }) => topic === null) ? 'Say what you can talk about there, and ClientSearch looks for posts to answer.' : `${platform.posts.length === 0 ? 'No posts' : 'Too few posts'} to answer yet. Look for some there; when a search cannot run, that page says why.`}</p>{/if}
          <p class="actions">
            {#each platform.holding as { id, name } (id)}<a class="button" href={addressOf(['app', 'communities', id], { client: client.id })}>Mark them done{platform.posts.length < platform.left ? ' or find more' : ''} in {name}</a>{/each}
            {#each platform.more as { id, name } (id)}<a class="button" href={addressOf(['app', 'communities', id], { client: client.id })}>Find posts to answer in {name}</a>{/each}
          </p>
        </section>
      {/each}
    </section>
  {/if}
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
              <PostLink find={task} />
              {#if !task.done && task.url !== null}<a class="button" href="{resolve('/app/finds/[id]', { id: task.id })}#done" data-sveltekit-preload-data="off" aria-label="Mark done {task.title ?? task.summary}">Mark done</a>{/if}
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
  section ul { margin: 0; overflow-wrap: anywhere; }
  .tasks { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .tasks li { display: grid; gap: .5rem; min-width: 0; }
  .tasks h3 { margin: 0; font-size: 1.1rem; }
  .tasks p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
