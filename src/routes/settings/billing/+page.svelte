<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import RefusedFields from '#lib/components/RefusedFields.svelte';
  import { dollars } from '#lib/finds.js';
  import { WAITING } from '#lib/credits.js';
  import { submitting } from '#lib/forms.js';
  import { placesText } from '#lib/pricing.js';
  let { data, form } = $props();
  let busy = $state('');
  let broken = $state<App.Error | null>(null);
  const billing = $derived(data.billing);
  const plan = $derived(billing?.plan ?? null);
  const products = $derived(billing?.products ?? []);
  const monthly = $derived(products.find(product => product.kind === 'monthly'));
  const lifetime = $derived(products.find(product => product.kind === 'lifetime'));
  const packs = $derived(products.filter(product => product.kind === 'pack'));
  const topUp = $derived(billing?.topUp ?? null);
  const toppedWith = $derived(packs.find(({ id }) => id === topUp?.pack));
  /** What the automatic top-up form holds: what was typed, or how it is set, or what most would pick. */
  const typed = $derived({ pack: topUp?.pack ?? packs[0]?.id ?? '', below: String(topUp?.below ?? 200), most: String(topUp?.most ?? 3), ...(form?.values?.pack === undefined ? {} : form.values) });
  const errors = $derived<Record<string, string>>(form?.errors ?? {});
  const described = (name: string) => ({ 'aria-invalid': errors[name] ? ('true' as const) : undefined, 'aria-describedby': errors[name] ? `${name}-error` : undefined });
  const day = (time: Date) => time.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
  const count = (credits: number) => credits.toLocaleString('en');
  /** When the plan credits left run out: with the last month that was added. */
  const planCreditsEnd = $derived(billing?.grants.find(grant => grant.expiresAt)?.expiresAt ?? null);
  const CAME_BACK = {
    paid: 'Paid. What you bought is here.',
    open: 'That checkout is not paid yet.',
    expired: 'That checkout ran out before it was paid. Nothing was charged.',
    failed: 'That checkout did not open. Nothing was charged.',
    unknown: 'Stripe did not say yet whether that checkout is paid. What you bought arrives as soon as it does.',
    refunded: 'That checkout was refunded.',
    card: 'Your card is saved.',
    'card-unknown': 'Stripe did not say yet whether your card is saved. Automatic top-up turns on as soon as it does.',
    'no-card': 'Stripe has not saved a card for you, so automatic top-up is off.'
  };
</script>

{#snippet buy(product: { id: string }, label: string, primary: boolean)}
  {#if billing?.sells}<form method="POST" action="?/buy" {@attach submitting(on => (busy = on ? product.id : ''))}>
    <input type="hidden" name="product" value={product.id} />
    <button class={{ primary }} disabled={busy !== ''}>{busy === product.id ? 'Opening Stripe…' : label}</button>
  </form>{/if}
{/snippet}

{#snippet manage(label: string)}
  <form method="POST" action="?/manage" {@attach submitting(on => (busy = on ? 'manage' : ''))}>
    <button disabled={busy !== ''}>{busy === 'manage' ? 'Opening Stripe…' : label}</button>
  </form>
{/snippet}

<!-- Going back from Stripe can show this page as it was left, with its button still busy. -->
<svelte:window onpageshow={event => event.persisted && (busy = '')} />
<svelte:head><title>Plan and credits · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Plan and credits</h1>
  {#if billing === null}
    <p class="card">This is your own server. Your searches run on your own provider keys, with no plan and no credits to buy. <a href="/settings/keys">See your provider keys</a></p>
  {:else}
    {#if !billing.sells}<p class="card" role="status">Plans, credits and cards can’t be bought or changed right now.</p>{/if}
    {#if billing.checkout}<p class={billing.checkout === 'paid' || billing.checkout === 'card' ? 'success' : 'card'} role="status">{CAME_BACK[billing.checkout]}</p>{/if}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}

    <section class="card stack" aria-labelledby="plan">
      <h2 id="plan">Plan</h2>
      {#if billing.lifetime}
        <p>{billing.workspace} has the lifetime plan. Its searches run on your own provider keys and use no credits.</p>
        <p><a class="button primary" href="/settings/keys">Add your provider keys</a></p>
      {:else if plan === null}
        <p>{billing.workspace} has no plan. The monthly plan gives you {count(monthly!.credits)} credits each month for {dollars(monthly!.cents)}. Each month starts at {count(monthly!.credits)} plan credits: what you did not use the month before is gone.</p>
        {@render buy(monthly!, `Get the monthly plan for ${dollars(monthly!.cents)} a month`, true)}
      {:else if plan.status !== 'active'}
        <p class="error" role="alert">Your last payment did not go through. Update your card, and your next month’s credits are added as soon as it is paid.</p>
      {:else if plan.endsAt}
        <p>{billing.workspace} has the monthly plan until {day(plan.endsAt)}. It is canceled and will not be charged again.</p>
      {:else}
        <p>{billing.workspace} has the monthly plan: {count(monthly!.credits)} credits each month for {dollars(monthly!.cents)}. It renews on {day(plan.renewsAt!)}.</p>
      {/if}
      {#if billing.customer && billing.sells}
        <p class="muted">Stripe keeps your card and your invoices, and is where you cancel.</p>
        {@render manage(plan !== null && plan.status !== 'active' ? 'Update your card' : 'Manage billing')}
      {/if}
    </section>

    {#if !billing.lifetime}
      <section class="card stack" aria-labelledby="lifetime">
        <h2 id="lifetime">Lifetime plan</h2>
        <p>Pay {dollars(lifetime!.cents)} once and ClientSearch is hosted for life. Your searches and their AI run on your own provider keys, so they use no credits.</p>
        <p>
          When you buy it, your searches wait until you save your keys.{plan ? ' Your monthly plan ends at once.' : ''}{billing.credits.total > 0 ? ' The credits you have left are not used on it.' : ''}
        </p>
        <p class="muted">{placesText(billing.places, billing.holdsPlace)}</p>
        {#if billing.places > 0 || billing.holdsPlace}{@render buy(lifetime!, `Get the lifetime plan for ${dollars(lifetime!.cents)}`, false)}{/if}
      </section>

      <section class="card stack" aria-labelledby="credits">
        <h2 id="credits">Credits</h2>
        <p class="total">{count(Math.max(0, billing.credits.total))} {billing.credits.total === 1 ? 'credit' : 'credits'} left</p>
        {#if billing.credits.total < 0}<p>You have used {count(-billing.credits.total)} more than you had. They come off the next credits you get.</p>{/if}
        {#if billing.credits.plan > 0 && planCreditsEnd}<p>{count(billing.credits.plan)} of them came with your plan and run out on {day(planCreditsEnd)}. They are used first.</p>{/if}
        {#if billing.wait !== 'none'}<p>{WAITING[billing.wait]}</p>{/if}
        <p><a href="/settings/usage">See what used them this month</a></p>
        {#if billing.sells}<h3>Add credits</h3>
        <p class="muted">You pay for a pack once, and its credits never run out.</p>
        <ul class="packs">
          {#each packs as pack (pack.id)}<li>{@render buy(pack, `Buy ${count(pack.credits)} credits for ${dollars(pack.cents)}`, false)}</li>{/each}
        </ul>{/if}
      </section>

      <section class="card stack" aria-labelledby="top-up">
        <h2 id="top-up">Automatic top-up</h2>
        <BrokenForm error={broken} />
        {#if form?.saved && !broken}<p class="success" role="status">Saved.</p>{/if}
        {#if topUp?.on}
          <p>On. When you have fewer than {count(topUp.below)} credits, we charge your card {dollars(toppedWith!.cents)} for {count(toppedWith!.credits)} more, at most {topUp.most} {topUp.most === 1 ? 'time' : 'times'} a month. This month: {topUp.bought}.</p>
          <form method="POST" action="?/stopTopUp" {@attach submitting(on => (busy = on ? 'stopTopUp' : ''), error => (broken = error))}>
            <button disabled={busy !== ''}>{busy === 'stopTopUp' ? 'Turning off…' : 'Turn off automatic top-up'}</button>
          </form>
        {:else if !billing.sells}
          <p>Off.</p>
        {:else}
          <p>Off. Turn it on, and we buy a pack for you when your credits run low.</p>
          {#if topUp?.refusedAt}<p class="error" role="alert">Your card was not charged on {day(topUp.refusedAt)}, so automatic top-up went off. Turn it on again to save another card.</p>{/if}
        {/if}
        {#if topUp?.buying}<p role="status">A pack is being bought right now. Its credits arrive once your card is charged.</p>{/if}
        {#if billing.sells}<form class="stack" method="POST" action="?/topUp" {@attach submitting(on => (busy = on ? 'topUp' : ''), error => (broken = error))}>
          <label>Pack to buy
            <select name="pack" value={typed.pack} {...described('pack')}>
              {#each packs as pack (pack.id)}<option value={pack.id}>{count(pack.credits)} credits for {dollars(pack.cents)}</option>{/each}
            </select>
          </label>
          {#if errors.pack}<p class="error" id="pack-error">{errors.pack}</p>{/if}
          <label>When fewer credits are left than <input name="below" type="number" min="1" step="1" required value={typed.below} {...described('below')} /></label>
          {#if errors.below}<p class="error" id="below-error">{errors.below}</p>{/if}
          <label>Packs a month, at most <input name="most" type="number" min="1" max="30" step="1" required value={typed.most} {...described('most')} /></label>
          {#if errors.most}<p class="error" id="most-error">{errors.most}</p>{/if}
          <p class="muted">{topUp?.on ? 'Save' : 'Turn it on'}, and you let ClientSearch charge the card Stripe keeps for you, without asking each time, until you turn this off. Stripe emails you a receipt for each charge.</p>
          <RefusedFields {errors} besides={['form']} refused="Automatic top-up was not saved" />
          <button disabled={busy !== ''}>{busy === 'topUp' ? 'Saving…' : topUp?.on ? 'Save automatic top-up' : 'Turn on automatic top-up'}</button>
        </form>{/if}
      </section>

      <section class="card stack" aria-labelledby="added">
        <h2 id="added">Credits added and refunded</h2>
        {#if billing.grants.length > 0}
          <table>
            <thead><tr><th scope="col">Date</th><th scope="col">Credits</th><th scope="col">From</th><th scope="col">Run out</th></tr></thead>
            <tbody>
              {#each billing.grants as grant (grant.id)}
                <tr><td>{day(grant.addedAt)}</td><td>{count(grant.credits)}</td><td>{grant.reason}</td><td>{grant.expiresAt ? day(grant.expiresAt) : grant.credits > 0 ? 'Never' : ''}</td></tr>
              {/each}
            </tbody>
          </table>
        {:else}
          <p>None yet.</p>
        {/if}
      </section>
    {/if}
  {/if}
</main>

<style>
  section p, section h3 { margin: 0; }
  .total { font-size: 1.5rem; font-weight: 600; }
  .packs { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0; padding: 0; list-style: none; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .4rem .5rem .4rem 0; text-align: left; border-bottom: 1px solid var(--line); }
</style>
