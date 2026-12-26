<script lang="ts">
  import { LEAD_STATUS_NAMES, leadsAddress, type LeadStatus } from '#lib/map.js';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  import { count } from '#lib/text.js';
  import type { LeadQuery } from '#lib/server/map/leads.js';

  let { data, form } = $props();
  let busy = $state(false);
  const query = $derived(data.query);
  type Lead = (typeof data.leads)[number];

  const MARKED: Record<LeadStatus, string> = { new: 'Back on the New list.', contacted: 'Marked as contacted.', hidden: 'Hidden. It is in the Hidden list.' };
  const WEBSITES: Record<LeadQuery['website'], string> = { without: 'No website of its own', none: 'No website at all', page: 'Only a social or booking page', own: 'Has its own website' };
  const BUTTONS: { status: LeadStatus; label: string }[] = [
    { status: 'contacted', label: 'Mark contacted' },
    { status: 'hidden', label: 'Hide' },
    { status: 'new', label: 'Move back to New' }
  ];
  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<LeadQuery>) => leadsAddress({ ...query, ...changes });
  const narrowed = $derived(query.website !== 'without' || query.search !== '' || query.reviews > 0 || query.phone !== '');
  const stars = (rating: number) => rating.toLocaleString('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const reviewsOf = ({ rating, reviews }: Lead) => {
    if (reviews === 0) return 'No reviews';
    const given = `${count(reviews)} ${reviews === 1 ? 'review' : 'reviews'}`;
    return rating === null ? given : `${stars(rating)} stars from ${given}`;
  };
</script>

{#snippet press({ status, label }: (typeof BUTTONS)[number], lead: Lead)}
  <form method="POST" action={leadsAddress(query, 'mark')} {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="business" value={lead.id} />
    <input type="hidden" name="status" value={status} />
    <button disabled={busy} aria-label="{label}: {lead.name}">{label}</button>
  </form>
{/snippet}

<svelte:head><title>Map search · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>Map search</h1>
    <a class="button primary" href="/app/map/searches">Map searches</a>
  </header>
  {#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.business ?? form.errors.status}</p>{/if}
  <!-- The pressed button goes with its business, so the message takes the focus, each time anew. -->
  {#key form}{#if form?.marked}<p class="success" role="status" tabindex="-1" {@attach focused}>{MARKED[form.marked]}</p>{/if}{/key}

  <nav aria-label="Lists of businesses" class="lists">
    {#each Object.entries(LEAD_STATUS_NAMES) as [status, name] (status)}
      <a class="button" href={listed({ status: status as LeadStatus, page: 1 })} aria-current={query.status === status ? 'page' : undefined}>{name}</a>
    {/each}
  </nav>

  <form method="GET" action="/app/map" class="filters">
    {#if query.status !== 'new'}<input type="hidden" name="status" value={query.status} />{/if}
    <label>
      Website
      <select name="website" value={query.website}>
        {#each Object.entries(WEBSITES) as [website, name] (website)}<option value={website}>{name}</option>{/each}
      </select>
    </label>
    <label>
      Search
      <select name="search" value={query.search}>
        <option value="">Every search</option>
        {#if query.search !== '' && !data.searches.some(search => search.id === query.search)}<option value={query.search}>A search you no longer have</option>{/if}
        {#each data.searches as search (search.id)}<option value={search.id}>{search.name}</option>{/each}
      </select>
    </label>
    <label>
      Fewest reviews
      <input name="reviews" type="number" min="0" max="1000000" value={query.reviews} />
    </label>
    <label class="choice"><input name="phone" type="checkbox" value="1" checked={query.phone === '1'} /> Has a phone number</label>
    <button>Show</button>
  </form>

  {#if data.leads.length > 0}
    <p class="muted">{count(data.total)} {data.total === 1 ? 'business' : 'businesses'}, those with the most reviews first. From <span translate="no">Google Maps</span>.</p>
    <ol class="leads">
      {#each data.leads as lead (lead.id)}
        <li class="card">
          <h2>{lead.name}</h2>
          <p class="muted">{[lead.category, reviewsOf(lead), lead.search].filter(Boolean).join(' · ')}</p>
          {#if lead.address}<p>{lead.address}</p>{/if}
          {#if lead.phone}<p><a href="tel:{lead.phone.replaceAll(/[^\d+]/g, '')}">{lead.phone}</a></p>{/if}
          <p>{#if lead.website === null}No website on <span translate="no">Google Maps</span>{:else}{lead.websiteKind === 'page' ? 'Only a page:' : 'Website:'} <a href={lead.website} target="_blank" rel="noopener noreferrer nofollow">{lead.website}</a>{/if}</p>
          <div class="actions">
            {#if lead.mapUrl}<a class="button" href={lead.mapUrl} target="_blank" rel="noopener noreferrer" translate="no" aria-label="Open in Google Maps: {lead.name}">Open in Google Maps</a>{/if}
            {#each BUTTONS.filter(({ status }) => status !== lead.status) as button (button.status)}{@render press(button, lead)}{/each}
          </div>
        </li>
      {/each}
    </ol>
  {:else}
    <div class="card empty">
      {#if data.searches.length === 0}
        <p>No businesses yet. <a href="/app/map/searches">Make your first map search</a> with a kind of business and a place.</p>
      {:else if query.page > 1}
        <p>No more businesses. <a href={listed({ page: 1 })}>Go to the first page</a></p>
      {:else if narrowed}
        <p>Nothing here matches. <a href={listed({ website: 'without', search: '', reviews: 0, phone: '' })}>Show every business in this list</a></p>
      {:else}
        <p>{query.status === 'new' ? 'Nothing new. Your ' : 'None yet. Your '}<a href="/app/map/searches">map searches</a> add businesses to the New list as they run.</p>
      {/if}
    </div>
  {/if}
  {#if data.leads.length > 0 && (query.page > 1 || data.more)}
    <nav aria-label="Pages of businesses" class="actions">
      {#if query.page > 1}<a class="button" href={listed({ page: query.page - 1 })}>More reviews</a>{/if}
      {#if data.more}<a class="button" href={listed({ page: query.page + 1 })}>Fewer reviews</a>{/if}
    </nav>
  {/if}
</main>

<style>
  .lists, .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .lists { margin: 1rem 0; }
  .lists a[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .85rem; align-items: end; margin-bottom: 1rem; }
  .filters .choice { padding: .65rem 0; }
  .leads { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .leads li { display: grid; gap: .5rem; min-width: 0; }
  .leads h2, .leads p, .empty p { margin: 0; overflow-wrap: anywhere; }
  .leads h2 { font-size: 1.1rem; }
</style>
