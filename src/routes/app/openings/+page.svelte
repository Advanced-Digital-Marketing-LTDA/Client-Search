<script lang="ts">
  import LeadMarks from '#lib/components/LeadMarks.svelte';
  import LeadsMarked from '#lib/components/LeadsMarked.svelte';
  import LeadTabs from '#lib/components/LeadTabs.svelte';
  import SearchPick from '#lib/components/SearchPick.svelte';
  import { HIRE_NAMES, openingsAddress } from '#lib/map.js';
  import { count } from '#lib/text.js';
  import type { OpeningQuery } from '#lib/server/openings/leads.js';

  let { data, form } = $props();
  let busy = $state(false);
  const query = $derived(data.query);

  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<OpeningQuery>) => openingsAddress({ ...query, ...changes });
  const narrowed = $derived(query.search !== '' || query.hires !== '');
  const dayOf = (posted: Date) => posted.toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
</script>

<svelte:head><title>Job openings · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>Job openings</h1>
    <a class="button primary" href="/app/openings/searches">Job searches</a>
  </header>
  <LeadsMarked {form} />
  <LeadTabs status={query.status} listAt={status => listed({ status, page: 1 })} what="job openings" />

  <form method="GET" action="/app/openings" class="filters">
    {#if query.status !== 'new'}<input type="hidden" name="status" value={query.status} />{/if}
    <SearchPick value={query.search} searches={data.searches} />
    <label>
      Open to
      <select name="hires" value={query.hires}>
        <option value="">Any of them</option>
        {#each Object.entries(HIRE_NAMES) as [hire, name] (hire)}<option value={hire}>{name}</option>{/each}
      </select>
    </label>
    <button>Show</button>
  </form>

  {#if data.leads.length > 0}
    <p class="muted">{count(data.total)} {data.total === 1 ? 'opening' : 'openings'}, the last found first. From <span translate="no">Google Jobs</span>, summed up by Claude.</p>
    <ol class="leads">
      {#each data.leads as lead (lead.id)}
        <li class="card">
          <h2>{lead.title}</h2>
          <p>{[lead.company, lead.business, lead.location].filter(Boolean).join(' · ')}</p>
          <p>{lead.summary}</p>
          <p class="muted">Open to: {lead.hires.map(hire => HIRE_NAMES[hire].toLowerCase()).join(', ')}{lead.pay ? ` · Pay: ${lead.pay}` : ''}{lead.postedAt ? ` · Posted ${dayOf(lead.postedAt)}` : ''}</p>
          {#if lead.search}<p class="muted">Found by: {lead.search}</p>{/if}
          <div class="actions">
            <a class="button" href={lead.url} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open the ad{lead.board ? ` on ${lead.board}` : ''}: {lead.name}">Open the ad{lead.board ? ` on ${lead.board}` : ''}</a>
            <LeadMarks {lead} action={openingsAddress(query, 'mark')} bind:busy />
          </div>
        </li>
      {/each}
    </ol>
  {:else}
    <div class="card empty">
      {#if data.searches.length === 0}
        <p>No job openings yet. <a href="/app/openings/searches">Make your first job search</a> with the service you offer and the businesses you want to work for.</p>
      {:else if query.page > 1}
        <p>No more openings. <a href={listed({ page: 1 })}>Go to the first page</a></p>
      {:else if narrowed}
        <p>Nothing here matches. <a href={listed({ search: '', hires: '' })}>Show every opening in this list</a></p>
      {:else}
        <p>{query.status === 'new' ? 'Nothing new. Your ' : 'None yet. Your '}<a href="/app/openings/searches">job searches</a> add openings to the New list as they run.</p>
      {/if}
    </div>
  {/if}
  {#if data.leads.length > 0 && (query.page > 1 || data.more)}
    <nav aria-label="Pages of job openings" class="actions">
      {#if query.page > 1}<a class="button" href={listed({ page: query.page - 1 })}>Newer</a>{/if}
      {#if data.more}<a class="button" href={listed({ page: query.page + 1 })}>Older</a>{/if}
    </nav>
  {/if}
</main>

<style>
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .85rem; align-items: end; margin-bottom: 1rem; }
  .leads { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .leads li { display: grid; gap: .5rem; min-width: 0; }
  .leads h2, .leads p, .empty p { margin: 0; overflow-wrap: anywhere; }
  .leads h2 { font-size: 1.1rem; }
</style>
