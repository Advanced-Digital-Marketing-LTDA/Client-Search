<script lang="ts">
  import { WAITING } from '#lib/credits.js';
  let { data } = $props();
  const usage = $derived(data.usage);
  const count = (value: number) => value.toLocaleString('en');
  const month = $derived(usage.month.toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }));
  /** Only a workspace that uses credits is shown the ones its reply ideas took. */
  const replies = $derived(data.credits !== null && usage.replies > 0);
  /** Whether an engine read X posts, which are counted beside its searches. */
  const posts = $derived(usage.engines.some(engine => engine.posts > 0));
</script>

{#snippet meter(id: string, label: string, total: number, { used, expected }: { used: number; expected: number })}
  <div class="stack">
    <h2 {id}>{label}</h2>
    <p class="total">{count(total)}</p>
    {#if expected > 0}
      <meter aria-labelledby={id} min="0" max={Math.max(used, expected)} value={used}>{count(used)}</meter>
      <p>Your running searches are estimated to take {count(expected)} in {month}. {used === 1 ? '1 is' : `${count(used)} are`} used so far.</p>
    {/if}
  </div>
{/snippet}

<svelte:head><title>Usage · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Usage</h1>
  <p>What {data.workspace} used in {month}, in UTC.</p>
  <section class="card stack" aria-label="This month">
    {#if data.credits}
      {@render meter('credits', 'Credits used', usage.credits.total, usage.credits)}
      {#if usage.credits.perPost > 0}<p>Each X post read takes {usage.credits.perPost} {usage.credits.perPost === 1 ? 'credit' : 'credits'} more than the estimate.</p>{/if}
      {#if usage.replies > 0}<p>Reply ideas took {count(usage.replies)}, outside the estimate.</p>{/if}
    {/if}
    {@render meter('searches', 'Paid searches', usage.searches.used, usage.searches)}
    {#if usage.searches.expected === 0}<p>You have no running searches on paid engines.</p>{/if}
    {#if usage.paused > 0}<p>{usage.paused === 1 ? 'Your paused search is' : `Your ${count(usage.paused)} paused searches are`} not in the estimate.</p>{/if}
    <p>Searches count once their run is done. Previews do not count.</p>
    {#if data.credits}
      {#if data.credits.wait !== 'none'}<p>{WAITING[data.credits.wait]}</p>{/if}
      <p>
        {data.credits.left < 0 ? `You have used ${count(-data.credits.left)} more than you had. They come off the next credits you get.` : `${count(data.credits.left)} ${data.credits.left === 1 ? 'credit' : 'credits'} left.`}
        <a href="/settings/billing">Go to plan and credits</a>
      </p>
    {:else}
      <p>Your searches run on <a href="/settings/keys">your own provider keys</a> and use no credits.</p>
    {/if}
  </section>

  <section class="card stack" aria-labelledby="engines">
    <h2 id="engines">What used them</h2>
    {#if usage.engines.length > 0 || replies}
      <table>
        <thead>
          <tr><th scope="col">Engine</th><th scope="col">Searches</th><th scope="col">Estimate</th>{#if posts}<th scope="col">X posts</th>{/if}{#if data.credits}<th scope="col">Credits</th>{/if}</tr>
        </thead>
        <tbody>
          {#each usage.engines as engine (engine.id)}
            <tr><th scope="row">{engine.name}</th><td>{count(engine.searches)}</td><td>{count(engine.expected)}</td>{#if posts}<td>{count(engine.posts)}</td>{/if}{#if data.credits}<td>{count(engine.credits)}</td>{/if}</tr>
          {/each}
          {#if replies}<tr><th scope="row">Reply ideas</th><td></td><td></td>{#if posts}<td></td>{/if}<td>{count(usage.replies)}</td></tr>{/if}
        </tbody>
      </table>
    {:else}
      <p>Nothing yet. <a href="/app/searches/new">Build a search</a>, and what it uses shows here.</p>
    {/if}
    <p class="muted">Bluesky, Hacker News and Mastodon are free.</p>
  </section>
</main>

<style>
  section p { margin: 0; }
  meter { width: 100%; height: 1rem; }
  .total { font-size: 1.5rem; font-weight: 600; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .4rem .5rem .4rem 0; text-align: left; border-bottom: 1px solid var(--line); }
  tbody th { font-weight: 400; }
  td { font-variant-numeric: tabular-nums; }
</style>
