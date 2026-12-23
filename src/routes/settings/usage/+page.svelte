<script lang="ts">
  let { data } = $props();
  const usage = $derived(data.usage);
  const count = (value: number) => value.toLocaleString('en');
  const month = $derived(usage.month.toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }));
  /** Engines that read X posts, which are counted beside their searches. */
  const posts = $derived(usage.engines.some(engine => engine.posts > 0));
</script>

{#snippet meter(id: string, label: string, { used, expected }: { used: number; expected: number })}
  <div class="stack">
    <h2 {id}>{label}</h2>
    <p class="total">{count(used)}</p>
    {#if expected > 0}
      <meter aria-labelledby={id} min="0" max={Math.max(used, expected)} value={used}>{count(used)} of {count(expected)}</meter>
      <p>{used > expected ? 'Over' : 'Of'} the {count(expected)} your running searches are estimated to take in {usage.estimateDays} days.</p>
    {:else}
      <p>You have no running searches on paid engines.</p>
    {/if}
  </div>
{/snippet}

<svelte:head><title>Usage · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Usage</h1>
  <p>What {data.workspace} used in {month}, in UTC.</p>
  <section class="card stack" aria-label="This month">
    {#if data.left !== null}{@render meter('credits', 'Credits used', usage.credits)}{/if}
    {@render meter('searches', 'Paid searches', usage.searches)}
    {#if data.left !== null && usage.credits.perPost > 0}<p>X posts take {usage.credits.perPost} {usage.credits.perPost === 1 ? 'credit' : 'credits'} each, on top of the estimate.</p>{/if}
    {#if usage.paused > 0}<p>{usage.paused === 1 ? 'Your paused search is' : `Your ${count(usage.paused)} paused searches are`} not in the estimate.</p>{/if}
    <p>
      {#if data.left !== null}<a href="/settings/billing">{count(Math.max(0, data.left))} {data.left === 1 ? 'credit' : 'credits'} left</a>{:else}Your searches run on <a href="/settings/keys">your own provider keys</a> and use no credits.{/if}
    </p>
  </section>

  <section class="card stack" aria-labelledby="engines">
    <h2 id="engines">What used them</h2>
    {#if usage.engines.length > 0 || usage.replies > 0}
      <table>
        <thead>
          <tr><th scope="col">Engine</th><th scope="col">Searches</th><th scope="col">Estimate</th>{#if posts}<th scope="col">X posts</th>{/if}{#if data.left !== null}<th scope="col">Credits</th>{/if}</tr>
        </thead>
        <tbody>
          {#each usage.engines as engine (engine.id)}
            <tr><th scope="row">{engine.name}</th><td>{count(engine.searches)}</td><td>{count(engine.expected)}</td>{#if posts}<td>{count(engine.posts)}</td>{/if}{#if data.left !== null}<td>{count(engine.credits)}</td>{/if}</tr>
          {/each}
          {#if data.left !== null && usage.replies > 0}<tr><th scope="row">Reply ideas</th><td></td><td></td>{#if posts}<td></td>{/if}<td>{count(usage.replies)}</td></tr>{/if}
        </tbody>
      </table>
    {:else}
      <p>Nothing yet. <a href="/app/searches/new">Build a search</a>, and what it uses shows here.</p>
    {/if}
    <p class="muted">Bluesky, Hacker News and Mastodon are always searched, free.</p>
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
