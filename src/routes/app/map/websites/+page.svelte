<script lang="ts">
  import LeadMarks from '#lib/components/LeadMarks.svelte';
  import LeadsMarked from '#lib/components/LeadsMarked.svelte';
  import LeadTabs from '#lib/components/LeadTabs.svelte';
  import MapFeeds from '#lib/components/MapFeeds.svelte';
  import SearchPick from '#lib/components/SearchPick.svelte';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  import { CHECK_OUTCOME_TEXT, pictureAddress, reviewsOf, websitesAddress, type WebsiteState } from '#lib/map.js';
  import { keepFresh } from '#lib/refresh.js';
  import { count } from '#lib/text.js';
  import type { WebsiteQuery } from '#lib/server/map/website-leads.js';

  let { data, form } = $props();
  let busy = $state(false);
  const query = $derived(data.query);
  const latest = $derived(data.checks.latest);
  const running = $derived(latest !== null && latest.outcome === null);

  // While a check runs, the page shows how far it got.
  $effect(() => (running ? keepFresh() : undefined));

  const FOUND: Record<WebsiteQuery['found'], string> = { bad: 'Bad or gone', gone: 'Gone only', unsure: 'Could not be checked', all: 'Every checked website' };
  const STATES: Record<Exclude<WebsiteState, 'scored'>, string> = {
    lost: 'Something else is at this address now',
    elsewhere: 'Only leads to a page on another site',
    down: 'Did not open on two days in a row',
    unreached: 'Did not open. ClientSearch tries once more after a day.',
    blocked: 'Could not be checked: it did not show its page to ClientSearch, or Claude refused to look at it'
  };
  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<WebsiteQuery>) => websitesAddress({ ...query, ...changes });
  const narrowed = $derived(query.found !== 'bad' || query.search !== '' || query.score !== 50 || query.phone !== '');
  const credits = (value: number) => `${count(value)} ${value === 1 ? 'credit' : 'credits'}`;
  const websites = (value: number) => `${count(value)} ${value === 1 ? 'website' : 'websites'}`;
  const VIEWS = { desktop: 'On a computer', phone: 'On a phone' } as const;
</script>

{#snippet problem(name: 'most' | 'search' | 'addresses')}
  {#if form?.errors?.[name]}<p class="error" id="{name}-error" role="alert">{form.errors[name]}</p>{/if}
{/snippet}

<svelte:head><title>Bad websites · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>Bad websites</h1>
    <a class="button" href="/app/map/searches">Map searches</a>
  </header>
  <MapFeeds />
  <LeadsMarked {form} />

  <section class="card stack" aria-labelledby="check">
    <h2 id="check">Check websites</h2>
    <p>ClientSearch opens each homepage once and takes a picture of it on a computer and on a phone. Claude looks at both and scores how bad the design is, from 0 to 100.</p>
    {#if latest && running}
      <!-- The form goes as its check begins, so this takes the focus, but not on a page opened meanwhile. -->
      <p role="status" tabindex="-1" {@attach form?.checking ? focused : undefined}>Checking. {count(latest.checked)} of {websites(latest.total)} done.</p>
    {:else}
      {#if form?.checking === 0}<p role="status">Added to your list. They were all checked in the last 30 days.</p>{/if}
      {#if latest?.outcome}<p>{CHECK_OUTCOME_TEXT[latest.outcome]} <span class="muted">Last check: {count(latest.checked)} of {websites(latest.total)}{latest.taken > 0 ? `, for ${credits(latest.taken)}` : ''}.</span></p>{/if}
      {#if data.left !== null}<p class="muted">You have {credits(data.left)} left. Each website Claude looks at takes {credits(1)}. One that does not open takes none.</p>{/if}
      <div class="forms">
        <form method="POST" action="?/check" class="stack" {@attach submitting(on => (busy = on))}>
          <h3>On your list</h3>
          <p>{data.checks.left === 0 ? 'No website is left to check.' : `${websites(data.checks.left)} not checked in the last 30 days, those of the businesses with the most reviews first.`}</p>
          {#if data.checks.left > 0}
            <label>
              Most websites to check
              <select name="most" value={form?.values?.most ?? String(data.choices[0]?.most)} aria-invalid={form?.errors?.most ? 'true' : undefined} aria-describedby={form?.errors?.most ? 'most-error' : undefined}>
                {#each data.choices as { most, credits: takes } (most)}<option value={String(most)}>{count(most)}{takes === null ? '' : `, up to ${credits(takes)}`}</option>{/each}
              </select>
            </label>
            {@render problem('most')}
            <SearchPick value={form?.values?.search ?? ''} searches={data.searches} problem={form?.errors?.search ? 'search-error' : undefined} />
            {@render problem('search')}
            <button class="primary" disabled={busy}>Check websites</button>
          {/if}
        </form>
        <form method="POST" action="?/add" class="stack" {@attach submitting(on => (busy = on))}>
          <h3>Your own</h3>
          <label>
            Web addresses, one on each line
            <textarea name="addresses" rows="4" required placeholder="example.com" aria-invalid={form?.errors?.addresses ? 'true' : undefined} aria-describedby={form?.errors?.addresses ? 'addresses-error' : undefined}>{form?.values?.addresses ?? ''}</textarea>
          </label>
          {@render problem('addresses')}
          <button disabled={busy}>Add and check</button>
        </form>
      </div>
    {/if}
  </section>

  <LeadTabs status={query.status} listAt={status => listed({ status, page: 1 })} />

  <form method="GET" action="/app/map/websites" class="filters">
    {#if query.status !== 'new'}<input type="hidden" name="status" value={query.status} />{/if}
    <label>
      Websites
      <select name="found" value={query.found}>
        {#each Object.entries(FOUND) as [found, name] (found)}<option value={found}>{name}</option>{/each}
      </select>
    </label>
    <label>
      Lowest score for bad
      <input name="score" type="number" min="0" max="100" value={query.score} />
    </label>
    <SearchPick value={query.search} searches={data.searches} />
    <label class="choice"><input name="phone" type="checkbox" value="1" checked={query.phone === '1'} /> Has a phone number</label>
    <button>Show</button>
  </form>

  {#if data.leads.length > 0}
    <p class="muted">{count(data.total)} {data.total === 1 ? 'business' : 'businesses'}, the worst websites first.</p>
    <ol class="leads">
      {#each data.leads as lead (lead.id)}
        <li class="card">
          <h2>{lead.name}</h2>
          {#if lead.check}
            {const { id, state, score, reasons, checkedAt } = $derived(lead.check)}
            <p><strong>{state === 'scored' ? `Bad design score: ${score} of 100` : STATES[state]}</strong></p>
            {#if reasons.length > 0}<ul>{#each reasons as reason, at (at)}<li>{reason}</li>{/each}</ul>{/if}
            {#if state === 'scored' || state === 'lost' || state === 'blocked'}
              <div class="pictures">
                {#each Object.entries(VIEWS) as [view, name] (view)}
                  <figure>
                    <a href={pictureAddress(id, view as keyof typeof VIEWS)} target="_blank" rel="noopener" aria-label="Open the picture: {lead.name}, {name.toLowerCase()}"><img src={pictureAddress(id, view as keyof typeof VIEWS)} alt="Homepage of {lead.name}, {name.toLowerCase()}" loading="lazy" /></a>
                    <figcaption class="muted">{name}</figcaption>
                  </figure>
                {/each}
              </div>
            {/if}
            <p class="muted">Checked on {checkedAt.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' })}</p>
          {/if}
          <p class="muted">{(lead.mapUrl ? [lead.category, reviewsOf(lead), lead.search] : ['Added by you']).filter(Boolean).join(' · ')}</p>
          {#if lead.address}<p>{lead.address}</p>{/if}
          {#if lead.phone}<p><a href="tel:{lead.phone.replaceAll(/[^\d+]/g, '')}">{lead.phone}</a></p>{/if}
          <p>Website: <a href={lead.website} target="_blank" rel="noopener noreferrer nofollow">{lead.website}</a></p>
          <div class="actions">
            {#if lead.mapUrl}<a class="button" href={lead.mapUrl} target="_blank" rel="noopener noreferrer" translate="no" aria-label="Open in Google Maps: {lead.name}">Open in Google Maps</a>{/if}
            <LeadMarks {lead} action={websitesAddress(query, 'mark')} bind:busy />
          </div>
        </li>
      {/each}
    </ol>
  {:else}
    <div class="card empty">
      {#if query.page > 1}
        <p>No more businesses. <a href={listed({ page: 1 })}>Go to the first page</a></p>
      {:else if narrowed}
        <p>Nothing here matches. <a href={listed({ found: 'bad', search: '', score: 50, phone: '' })}>Show every bad website in this list</a></p>
      {:else if latest === null}
        <p>No website checked yet. Check those on your list, or add your own.{#if data.searches.length === 0}{' '}<a href="/app/map/searches">A map search</a> fills your list.{/if}</p>
      {:else}
        <p>{query.status === 'new' ? 'No bad website here yet.' : 'None yet.'} <a href={listed({ found: 'all' })}>Show every checked website</a></p>
      {/if}
    </div>
  {/if}
  {#if data.leads.length > 0 && (query.page > 1 || data.more)}
    <nav aria-label="Pages of businesses" class="actions">
      {#if query.page > 1}<a class="button" href={listed({ page: query.page - 1 })}>Worse websites</a>{/if}
      {#if data.more}<a class="button" href={listed({ page: query.page + 1 })}>Better websites</a>{/if}
    </nav>
  {/if}
</main>

<style>
  .stack p, .stack h3 { margin: 0; }
  .forms { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(18rem, 100%), 1fr)); gap: 1.5rem; }
  .forms form { align-content: start; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .85rem; align-items: end; margin-bottom: 1rem; }
  .filters .choice { padding: .65rem 0; }
  .leads { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .leads > li { display: grid; gap: .5rem; min-width: 0; }
  .leads h2, .leads p, .leads ul, .empty p { margin: 0; overflow-wrap: anywhere; }
  .leads h2 { font-size: 1.1rem; }
  .pictures { display: flex; flex-wrap: wrap; gap: 1rem; }
  .pictures figure { margin: 0; }
  .pictures img { display: block; height: 16rem; max-width: 100%; object-fit: cover; object-position: left top; border: 1px solid var(--line); border-radius: var(--radius); }
</style>
