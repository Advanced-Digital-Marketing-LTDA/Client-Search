<script lang="ts">
  import { monthlyBill, PLAN_CREDITS } from '#lib/pricing.js';
  import { creditsTogether, type Estimate, type QueryCredits } from '#lib/search/estimate.js';

  let { estimate, queries, names, takesCredits, others, expected }: { estimate: Estimate; queries: QueryCredits; names: Record<string, string>; takesCredits: boolean; others: Pick<Estimate, 'credits' | 'perPost'> & { queries: QueryCredits }; expected: number | null } = $props();

  const whole = (value: number) => Math.round(value).toLocaleString('en');
  const dollars = (cents: number) => (cents / 100).toLocaleString('en', { style: 'currency', currency: 'USD' });
  const bill = $derived(monthlyBill(creditsTogether(queries, others.queries)));
  const perPost = $derived(Math.max(estimate.perPost, others.perPost));
</script>

<section class="card stack" aria-labelledby="estimate-heading">
  <h2 id="estimate-heading">Estimate</h2>
  <dl class="figures">
    {#if estimate.providers.length > 0}<div><dt>Runs a month</dt><dd>{whole(estimate.runs)}</dd></div>{/if}
    <div><dt>Paid searches a month</dt><dd>{whole(estimate.searches)}</dd></div>
    {#if expected !== null}<div><dt>Finds a month, about</dt><dd>{whole(expected)}</dd></div>{/if}
    {#if takesCredits}
      <div><dt>Credits each run</dt><dd>{whole(estimate.creditsPerRun)}</dd></div>
      <div><dt>Credits a {estimate.period.name}</dt><dd>{whole(estimate.period.credits)}</dd></div>
      <div><dt>Credits a month</dt><dd>{whole(estimate.credits)}</dd></div>
    {:else}
      {#each estimate.providers as provider (provider.id)}
        <div><dt>On your {names[provider.id]} key</dt><dd>{whole(provider.searches)}</dd></div>
      {/each}
    {/if}
  </dl>
  {#if takesCredits}
    {#if others.credits > 0}<p>With your other searches: {whole(bill.total)} credits a month.</p>{/if}
    {#if perPost > 0}<p>Plus {perPost} {perPost === 1 ? 'credit' : 'credits'} for each X post read.</p>{/if}
    {#if bill.over > 0}
      <p>
        That is {whole(bill.over)} over the monthly plan’s {whole(PLAN_CREDITS)} credits. Packs that cover it: {bill.packs.map(({ pack, count }) => `${count} × ${whole(pack.credits)}`).join(' and ')}, {dollars(bill.cents)} a month.
      </p>
    {:else if perPost > 0}
      <p>That leaves {whole(bill.left)} of the monthly plan’s {whole(PLAN_CREDITS)} credits for X posts.</p>
    {:else}
      <p>The monthly plan’s {whole(PLAN_CREDITS)} credits cover it.</p>
    {/if}
  {/if}
  <p class="muted">Bluesky, Hacker News and Mastodon are always searched, free.</p>
</section>

<style>
  .figures { display: flex; flex-wrap: wrap; gap: 1rem 2rem; margin: 0; }
  .figures div { display: grid; }
  dt { color: var(--muted); }
  dd { margin: 0; font-size: 1.4rem; font-weight: 600; font-variant-numeric: tabular-nums; }
</style>
