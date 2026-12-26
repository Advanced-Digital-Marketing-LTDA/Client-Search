<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  import { leadsAddress, MAP_OUTCOME_TEXT } from '#lib/map.js';
  import { count } from '#lib/text.js';

  let { data, form } = $props();
  let busy = $state(false);
  let deleting = $state('');
  /** The search whose deletion was called off last, whose button takes the focus back. */
  let kept = $state('');
  const running = $derived(data.searches.some(search => search.running));
  const added = (value: number) => `${count(value)} new ${value === 1 ? 'business' : 'businesses'}`;
  const nameOf = ({ kind, place }: { kind: string; place: string }) => `${kind} in ${place}`;
  const leadsIn = (search: string) => leadsAddress({ website: 'without', status: 'new', search, reviews: 0, phone: '', page: 1 });

  const REFRESH_MS = 5_000;
  // While a search runs, the page shows how far it got.
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => void invalidateAll(), REFRESH_MS);
    return () => clearInterval(timer);
  });
</script>

{#snippet act(action: 'run' | 'delete', label: string, { id, name }: { id: string; name: string })}
  <form method="POST" action="?/{action}" {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="search" value={id} />
    <button class={{ danger: action === 'delete' }} disabled={busy} aria-label="{label}: {name}">{label}</button>
  </form>
{/snippet}

<svelte:head><title>Map searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/map">Back to your businesses</a></p>
  <h1>Map searches</h1>
  {#if form?.errors?.form ?? form?.errors?.search}<p class="error" role="alert">{form?.errors?.form ?? form?.errors?.search}</p>{/if}
  {#if form?.began && running}<p class="success" role="status">Searching for {form.began}. Businesses show up as they are found.</p>{/if}

  <form method="POST" action="?/add" class="card stack" {@attach submitting(on => (busy = on))}>
    <h2>New map search</h2>
    <label>
      Kind of business
      <input name="kind" required maxlength="100" placeholder="plumbers" value={form?.values?.kind ?? ''} aria-invalid={form?.errors?.kind ? 'true' : undefined} aria-describedby={form?.errors?.kind ? 'kind-error' : undefined} />
    </label>
    {#if form?.errors?.kind}<p class="error" id="kind-error" role="alert">{form.errors.kind}</p>{/if}
    <label>
      Place
      <input name="place" required maxlength="100" placeholder="Austin, TX" value={form?.values?.place ?? ''} aria-invalid={form?.errors?.place ? 'true' : undefined} aria-describedby={form?.errors?.place ? 'place-error' : 'place-help'} />
    </label>
    {#if form?.errors?.place}<p class="error" id="place-error" role="alert">{form.errors.place}</p>{:else}<p class="muted" id="place-help">A city, a ZIP code or a neighborhood.</p>{/if}
    <label>
      Most businesses to get
      <select name="most" value={form?.values?.most ?? String(data.choices[0]?.most)} aria-invalid={form?.errors?.most ? 'true' : undefined} aria-describedby={form?.errors?.most ? 'most-error' : undefined}>
        {#each data.choices as { most, credits } (most)}<option value={String(most)}>{count(most)}{credits === null ? '' : `, up to ${count(credits)} credits`}</option>{/each}
      </select>
    </label>
    {#if form?.errors?.most}<p class="error" id="most-error" role="alert">{form.errors.most}</p>{/if}
    {#if data.left !== null}<p class="muted">You have {count(data.left)} {data.left === 1 ? 'credit' : 'credits'} left. Credits a search does not use come back when it ends. Businesses ClientSearch read in the last 30 days take none.</p>{/if}
    <button class="primary" disabled={busy}>Search</button>
  </form>

  {#each data.searches as search (search.id)}
    {const name = $derived(nameOf(search))}
    <section class="card stack" aria-labelledby="search-{search.id}">
      <h2 id="search-{search.id}">{name}</h2>
      {#if search.running}
        <p>Searching{search.area ? ` ${search.area}` : ''}. {added(search.added)} so far.</p>
      {:else if search.outcome}
        <p>{MAP_OUTCOME_TEXT[search.outcome]}</p>
        <p class="muted">Last run: {added(search.added)}{search.area ? ` in ${search.area}` : ''}{search.taken > 0 ? `, for ${count(search.taken)} credits` : ''}.</p>
      {/if}
      <div class="actions">
        <a class="button" href={leadsIn(search.id)} aria-label="See businesses: {name}">See businesses</a>
        {#if !search.running}{@render act('run', search.outcome === 'more' ? 'Get more' : 'Search again', { id: search.id, name })}{/if}
        {#if deleting === search.id}
          <p tabindex="-1" {@attach focused}>Delete it? Its businesses stay.</p>
          {@render act('delete', 'Yes, delete', { id: search.id, name })}
          <button onclick={() => ([deleting, kept] = ['', search.id])} aria-label="Keep: {name}">Keep</button>
        {:else}
          <button class="danger" {@attach kept === search.id && focused} onclick={() => (deleting = search.id)} aria-label="Delete: {name}">Delete</button>
        {/if}
      </div>
    </section>
  {:else}
    <p>No map searches yet.</p>
  {/each}
</main>

<style>
  .stack p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  h2, .button, button { overflow-wrap: anywhere; }
</style>
