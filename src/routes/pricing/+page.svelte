<script lang="ts">
  import Table from '#lib/components/Table.svelte';
  import { dollars } from '#lib/finds.js';
  import { LIFETIME_CENTS, PACKS, placesText, PLAN_CENTS, PLAN_CREDITS } from '#lib/pricing.js';
  import { count } from '#lib/text.js';
  let { data } = $props();
  const COVERS = { site: ', and each site is a search of its own', platform: ', and each platform is a search of its own', all: ', and the open web is a search of its own' };
  const credits = (value: number) => `${count(value)} ${value === 1 ? 'credit' : 'credits'}`;
  const start = $derived(data.signedIn ? { href: '/settings/billing', label: 'Go to plan and credits' } : { href: '/signup', label: 'Create your account' });
  const SOURCE = 'https://github.com/Advanced-Digital-Marketing-LTDA/Client-Search';
</script>

<svelte:head>
  <title>Pricing · ClientSearch</title>
  <meta name="description" content="ClientSearch costs {dollars(PLAN_CENTS)} a month, or {dollars(LIFETIME_CENTS)} once on your own provider keys. Running it on your own server is free." />
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main>
  <p><a href="/">ClientSearch</a></p>
  <h1>Pricing</h1>
  <p class="lead">Preview your first search free. Then pick how you pay.</p>

  <div class="plans">
    <section class="card stack" aria-labelledby="monthly">
      <h2 id="monthly">Monthly</h2>
      <p class="price">{dollars(PLAN_CENTS)} a month</p>
      <p>{count(PLAN_CREDITS)} credits each month, for searches, map, Instagram and job searches, website checks and reply ideas on our provider accounts.</p>
      <p>Each month starts at {count(PLAN_CREDITS)} plan credits. The ones you did not use the month before expire.</p>
      <p>Cancel at any time, and it lasts until the end of the month you paid for.</p>
      <p><a class="button primary" href={start.href}>{start.label}</a></p>
    </section>

    <section class="card stack" aria-labelledby="packs">
      <h2 id="packs">Credit packs</h2>
      <ul>
        {#each PACKS as pack (pack.credits)}<li><strong>{count(pack.credits)} credits</strong> for {dollars(pack.cents)}</li>{/each}
      </ul>
      <p>You pay for a pack once, and its credits never expire. Buy one on top of the monthly plan, or on its own.</p>
      <p>Your plan credits are used first.</p>
      <p>Save a card and turn on automatic top-up to have a pack bought for you when your credits run low. It is off until you do, and you set how many packs a month it can buy.</p>
    </section>

    <section class="card stack" aria-labelledby="lifetime">
      <h2 id="lifetime">Lifetime</h2>
      <p class="price">{dollars(LIFETIME_CENTS)} once</p>
      <p>ClientSearch is hosted for life. Your searches and their AI run on your own provider keys, so they use no credits.</p>
      <p>{placesText(data.places, false)}</p>
    </section>

    <section class="card stack" aria-labelledby="self-hosted">
      <h2 id="self-hosted">Your own server</h2>
      <p class="price">Free</p>
      <p>Run ClientSearch yourself, for yourself or your business, on your own provider keys.</p>
      <p><a href={SOURCE}>Get the source code</a></p>
    </section>
  </div>

  <section class="card stack" aria-labelledby="credits">
    <h2 id="credits">What takes credits</h2>
    <Table>
      <thead><tr><th scope="col">What</th><th scope="col">Credits</th></tr></thead>
      <tbody>
        {#each data.engines as engine (engine.id)}
          <tr><th scope="row">{engine.name}</th><td>{engine.bySite ? engine.bySite.map(site => `${credits(site.credits)} a search on ${site.name}`).join(', ') : engine.perCall > 0 ? `${credits(engine.perCall)} a search${engine.perOpenCall === engine.perCall ? '' : `, ${engine.perOpenCall} on the open web`}${engine.callFor === null ? '' : COVERS[engine.callFor]}` : `${credits(engine.perPost)} for each X post read`}</td></tr>
        {/each}
        <tr><th scope="row">Map search</th><td>{credits(data.map.place)} to find the place, and {data.map.page} for each page of up to {data.map.businesses} businesses</td></tr>
        <tr><th scope="row">Website check</th><td>{credits(data.websiteCredits)} for each website Claude looks at</td></tr>
        <tr><th scope="row">Instagram search</th><td>{credits(data.instagram.page)} for each page of up to {data.instagram.results} results</td></tr>
        <tr><th scope="row">Job search</th><td>{credits(data.openings.page)} for each page of Google Jobs</td></tr>
        <tr><th scope="row">Reply idea</th><td>{credits(data.replyCredits)}</td></tr>
        <tr><th scope="row">Bluesky, Hacker News and Mastodon</th><td>Free</td></tr>
        <tr><th scope="row">AI scoring of each find</th><td>Free</td></tr>
      </tbody>
    </Table>
  </section>

  <section class="card stack" aria-labelledby="month">
    <h2 id="month">What a month takes</h2>
    <p>On average in {data.monthDays} days, for one phrase that takes one search at 1 credit each time it runs. The search builder shows the estimate for yours before you save it.</p>
    <Table>
      <thead><tr><th scope="col">It runs</th><th scope="col">Credits a month</th></tr></thead>
      <tbody>
        {#each data.frequencies as frequency (frequency.id)}<tr><th scope="row">{frequency.label}</th><td>{count(frequency.runs)}</td></tr>{/each}
      </tbody>
    </Table>
  </section>
</main>

<style>
  .lead { font-size: 1.15rem; color: var(--muted); }
  .plans { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); margin-bottom: 1rem; }
  .plans .card { margin: 0; align-content: start; }
  .card p, ul { margin: 0; }
  ul { padding-left: 1.1rem; }
  .price { font-size: 1.5rem; font-weight: 600; }
</style>
