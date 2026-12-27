<script lang="ts">
  import SavedMapSearches from '#lib/components/SavedMapSearches.svelte';
  import { submitting } from '#lib/forms.js';
  import { leadsAddress, MAP_OUTCOME_TEXT } from '#lib/map.js';
  import { count } from '#lib/text.js';

  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Map searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/map">Back to your businesses</a></p>
  <h1>Map searches</h1>
  {#if form?.errors?.form ?? form?.errors?.search}<p class="error" role="alert">{form?.errors?.form ?? form?.errors?.search}</p>{/if}
  {#if form?.began && data.searches.some(search => search.running)}<p class="success" role="status">Searching for {form.began}. Businesses show up as they are found.</p>{/if}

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

  <SavedMapSearches searches={data.searches} outcomeText={MAP_OUTCOME_TEXT} listOf={search => leadsAddress({ website: 'without', status: 'new', search, reviews: 0, phone: '', page: 1 })} bind:busy>
    {#snippet none()}<p>No map searches yet.</p>{/snippet}
  </SavedMapSearches>
</main>

<style>
  .stack p { margin: 0; }
</style>
