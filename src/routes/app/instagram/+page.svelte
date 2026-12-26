<script lang="ts">
  import LeadMarks from '#lib/components/LeadMarks.svelte';
  import LeadsMarked from '#lib/components/LeadsMarked.svelte';
  import LeadTabs from '#lib/components/LeadTabs.svelte';
  import SearchPick from '#lib/components/SearchPick.svelte';
  import { companiesAddress } from '#lib/map.js';
  import { count } from '#lib/text.js';
  import type { CompanyQuery } from '#lib/server/instagram/leads.js';

  let { data, form } = $props();
  let busy = $state(false);
  const query = $derived(data.query);

  const CONTACTS: Record<CompanyQuery['contact'], string> = { '': 'Any', phone: 'Has a phone number', email: 'Has an email address' };
  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<CompanyQuery>) => companiesAddress({ ...query, ...changes });
  const narrowed = $derived(query.search !== '' || query.contact !== '');
</script>

<svelte:head><title>On Instagram · ClientSearch</title></svelte:head>

<main>
  <p><a href="/app">Back to your finds</a></p>
  <header class="bar">
    <h1>On Instagram</h1>
    <a class="button primary" href="/app/instagram/searches">Instagram searches</a>
  </header>
  <LeadsMarked {form} />
  <LeadTabs status={query.status} listAt={status => listed({ status, page: 1 })} />

  <form method="GET" action="/app/instagram" class="filters">
    {#if query.status !== 'new'}<input type="hidden" name="status" value={query.status} />{/if}
    <SearchPick value={query.search} searches={data.searches} />
    <label>
      Contact details
      <select name="contact" value={query.contact}>
        {#each Object.entries(CONTACTS) as [contact, name] (contact)}<option value={contact}>{name}</option>{/each}
      </select>
    </label>
    <button>Show</button>
  </form>

  {#if data.leads.length > 0}
    <p class="muted">{count(data.total)} {data.total === 1 ? 'company' : 'companies'}, the newest first. From Instagram accounts <span translate="no">Google</span> shows.</p>
    <ol class="leads">
      {#each data.leads as lead (lead.id)}
        <li class="card">
          <h2>{lead.name}</h2>
          <p class="muted">{[`@${lead.handle}`, lead.city, lead.search].filter(Boolean).join(' · ')}</p>
          {#if lead.phone}<p><a href="tel:{lead.phone.replaceAll(/[^\d+]/g, '')}">{lead.phone}</a></p>{/if}
          {#if lead.email}<p><a href="mailto:{lead.email}">{lead.email}</a></p>{/if}
          <div class="actions">
            <a class="button" href={lead.profileUrl} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open on Instagram: {lead.name}">Open on Instagram</a>
            <LeadMarks {lead} action={companiesAddress(query, 'mark')} bind:busy />
          </div>
        </li>
      {/each}
    </ol>
  {:else}
    <div class="card empty">
      {#if data.searches.length === 0}
        <p>No companies yet. <a href="/app/instagram/searches">Make your first Instagram search</a> with a kind of company and a place.</p>
      {:else if query.page > 1}
        <p>No more companies. <a href={listed({ page: 1 })}>Go to the first page</a></p>
      {:else if narrowed}
        <p>Nothing here matches. <a href={listed({ search: '', contact: '' })}>Show every company in this list</a></p>
      {:else}
        <p>{query.status === 'new' ? 'Nothing new. Your ' : 'None yet. Your '}<a href="/app/instagram/searches">Instagram searches</a> add companies to the New list as they run.</p>
      {/if}
    </div>
  {/if}
  {#if data.leads.length > 0 && (query.page > 1 || data.more)}
    <nav aria-label="Pages of companies" class="actions">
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
