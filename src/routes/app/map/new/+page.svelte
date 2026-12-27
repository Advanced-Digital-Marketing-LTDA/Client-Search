<script lang="ts">
  import LeadMarks from '#lib/components/LeadMarks.svelte';
  import LeadsMarked from '#lib/components/LeadsMarked.svelte';
  import LeadTabs from '#lib/components/LeadTabs.svelte';
  import MapFeeds from '#lib/components/MapFeeds.svelte';
  import NotReachable from '#lib/components/NotReachable.svelte';
  import SearchPick from '#lib/components/SearchPick.svelte';
  import { submitting } from '#lib/forms.js';
  import { listingsAddress, LOOK_OUTCOME_TEXT, reviewsOf } from '#lib/map.js';
  import { keepFresh } from '#lib/refresh.js';
  import { count, dayText } from '#lib/text.js';
  import type { ListingQuery } from '#lib/server/map/listings.js';

  let { data, form } = $props();
  let busy = $state(false);
  const query = $derived(data.query);
  const watched = $derived(data.watches.filter(({ watch }) => watch !== null));
  const looking = $derived(data.watches.some(({ watch }) => watch?.looking));

  // While a look goes on, the page shows what it finds.
  $effect(() => (looking ? keepFresh() : undefined));

  const DAYS: Record<ListingQuery['days'], string> = { 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days', 365: 'Last year', '': 'Any time' };
  const WEBSITES: Record<ListingQuery['website'], string> = { any: 'With or without a website', without: 'No website of its own', bad: 'Bad website' };
  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<ListingQuery>) => listingsAddress({ ...query, ...changes });
  const narrowed = $derived(query.days !== '' || query.website !== 'any' || query.search !== '' || query.phone !== '');
  const credits = (value: number) => `${count(value)} ${value === 1 ? 'credit' : 'credits'}`;
  const listings = (value: number) => `${count(value)} new ${value === 1 ? 'listing' : 'listings'}`;
  const dayOf = (date: Date) => date.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
</script>

<svelte:head><title>New listings · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>New listings</h1>
    <a class="button" href="/app/map/searches">Map searches</a>
  </header>
  <MapFeeds />
  <LeadsMarked {form} />

  <section class="card stack" aria-labelledby="watch">
    <h2 id="watch">Watch your map searches</h2>
    <p>ClientSearch looks through the place of a watched search once a day and lists the businesses that were not on <span translate="no">Google Maps</span> before, also those that are still to open. The first look notes which are there already, so new ones show up from the day after. One with more than {data.takes.reviews} reviews was there before, so it is not listed here.</p>
    {#if form?.errors?.search ?? form?.errors?.most}<p class="error" role="alert">{form?.errors?.search ?? form?.errors?.most}</p>{/if}
    {#if form?.watching}<p class="success" role="status">Watching {form.watching}.</p>{/if}
    {#if form?.unwatched}<p class="success" role="status">No longer watched. What it found stays on your list.</p>{/if}
    {#if data.left !== null}<p class="muted">You have {credits(data.left)} left. The first look takes {credits(data.takes.place)}, and after it each business it reads that was not listed before {count(data.takes.listing)}, also when that turns out not to be new. A day without any takes none, and alerts take none.</p>{/if}
    {#if data.watches.length === 0}
      <p>You have no map search to watch yet. <a href="/app/map/searches">Make one</a> with a kind of business and a place.</p>
    {:else}
      <ul class="watches">
        {#each data.watches as { id, name, watch, emailFailedAt } (id)}
          <li>
            <h3>{name}</h3>
            {#if watch}
              <p>{#if watch.looking}Looking now.{:else if watch.outcome}{LOOK_OUTCOME_TEXT[watch.outcome]}{/if}
                {#if watch.lookedAt && !watch.looking}<span class="muted">Last look on {dayOf(watch.lookedAt)}: {listings(watch.added)}{watch.taken > 0 ? `, for ${credits(watch.taken)}` : ''}.</span>{/if}</p>
              {#if watch.notify && !data.reachable}<NotReachable />{/if}
              {#if emailFailedAt}<p class="error">An email of its new listings may not have reached you on {dayText(emailFailedAt.toISOString().slice(0, 10))}.</p>{/if}
            {/if}
            <div class="actions">
              <form method="POST" action="?/watch" class="actions" {@attach submitting(on => (busy = on))}>
                <input type="hidden" name="search" value={id} />
                <label>
                  Most businesses a day
                  <select name="most" aria-label="Most businesses a day: {name}" value={String(watch?.most ?? data.choices[0]?.most)}>
                    {#each data.choices as { most, credits: takes } (most)}<option value={String(most)}>{count(most)}{takes === null ? '' : `, up to ${credits(takes)}`}</option>{/each}
                  </select>
                </label>
                <label class="choice"><input name="notify" type="checkbox" checked={watch?.notify ?? true} aria-label="Notify me of new listings: {name}" /> Notify me</label>
                <label class="choice"><input name="email" type="checkbox" checked={watch?.email ?? false} aria-label="Email me new listings: {name}" /> Email me</label>
                <button disabled={busy} aria-label="{watch ? 'Save' : 'Watch'}: {name}">{watch ? 'Save' : 'Watch'}</button>
              </form>
              {#if watch}
                <form method="POST" action="?/unwatch" {@attach submitting(on => (busy = on))}>
                  <input type="hidden" name="search" value={id} />
                  <button disabled={busy} aria-label="Stop watching: {name}">Stop watching</button>
                </form>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <LeadTabs status={query.status} listAt={status => listed({ status, page: 1 })} />

  <form method="GET" action="/app/map/new" class="filters">
    {#if query.status !== 'new'}<input type="hidden" name="status" value={query.status} />{/if}
    <label>
      Listed in
      <select name="days" value={query.days}>
        {#each Object.entries(DAYS) as [days, name] (days)}<option value={days}>{name}</option>{/each}
      </select>
    </label>
    <label>
      Website
      <select name="website" value={query.website}>
        {#each Object.entries(WEBSITES) as [website, name] (website)}<option value={website}>{name}</option>{/each}
      </select>
    </label>
    <SearchPick value={query.search} searches={data.searches} />
    <label class="choice"><input name="phone" type="checkbox" value="1" checked={query.phone === '1'} /> Has a phone number</label>
    <button>Show</button>
  </form>

  {#if data.leads.length > 0}
    <p class="muted">{count(data.total)} {data.total === 1 ? 'business' : 'businesses'}, the newest first. From <span translate="no">Google Maps</span>.</p>
    <ol class="leads">
      {#each data.leads as lead (lead.id)}
        <li class="card">
          <h2>{lead.name}</h2>
          {#if lead.opening}<p><strong>Not open yet when last read</strong></p>{/if}
          <p class="muted">{[lead.listedAt && `New on ${dayOf(lead.listedAt)}`, lead.category, reviewsOf(lead), lead.search].filter(Boolean).join(' · ')}</p>
          {#if lead.address}<p>{lead.address}</p>{/if}
          {#if lead.phone}<p><a href="tel:{lead.phone.replaceAll(/[^\d+]/g, '')}">{lead.phone}</a></p>{/if}
          <p>{#if lead.website === null}No website on <span translate="no">Google Maps</span>{:else}{lead.websiteKind === 'page' ? 'Only a page:' : 'Website:'} <a href={lead.website} target="_blank" rel="noopener noreferrer nofollow">{lead.website}</a>{/if}</p>
          {#if lead.check?.score != null}<p>Bad design score: {lead.check.score} of 100</p>{/if}
          <div class="actions">
            <a class="button" href={lead.mapUrl} target="_blank" rel="noopener noreferrer" translate="no" aria-label="Open in Google Maps: {lead.name}">Open in Google Maps</a>
            <LeadMarks {lead} action={listingsAddress(query, 'mark')} bind:busy />
          </div>
        </li>
      {/each}
    </ol>
  {:else}
    <div class="card empty">
      {#if query.page > 1}
        <p>No more businesses. <a href={listed({ page: 1 })}>Go to the first page</a></p>
      {:else if watched.length === 0 && data.total === 0 && query.status === 'new'}
        <p>Watch a map search to have its new listings here.</p>
      {:else if narrowed}
        <p>Nothing here matches. <a href={listed({ days: '', website: 'any', search: '', phone: '' })}>Show every new listing in this list</a></p>
      {:else}
        <p>No new listings yet.</p>
      {/if}
    </div>
  {/if}
  {#if data.leads.length > 0 && (query.page > 1 || data.more)}
    <nav aria-label="Pages of businesses" class="actions">
      {#if query.page > 1}<a class="button" href={listed({ page: query.page - 1 })}>Newer</a>{/if}
      {#if data.more}<a class="button" href={listed({ page: query.page + 1 })}>Older</a>{/if}
    </nav>
  {/if}
</main>

<style>
  .stack p, .watches h3 { margin: 0; }
  .watches { display: grid; gap: 1.25rem; margin: 0; padding: 0; list-style: none; }
  .watches li { display: grid; gap: .5rem; min-width: 0; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .85rem; align-items: end; margin-bottom: 1rem; }
  .choice { padding: .65rem 0; }
  .leads { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .leads li { display: grid; gap: .5rem; min-width: 0; }
  .leads h2, .leads p, .empty p { margin: 0; overflow-wrap: anywhere; }
  .leads h2 { font-size: 1.1rem; }
</style>
