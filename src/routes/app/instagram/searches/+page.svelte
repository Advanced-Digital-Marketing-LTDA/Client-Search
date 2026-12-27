<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import SavedMapSearches from '#lib/components/SavedMapSearches.svelte';
  import { submitting } from '#lib/forms.js';
  import { companiesAddress, INSTAGRAM_OUTCOME_TEXT } from '#lib/map.js';
  import { count } from '#lib/text.js';

  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  let suggesting = $state(false);
  const errors = $derived<Record<string, string>>(form?.errors ?? {});
  const values = $derived<Record<string, string>>((form && 'values' in form && form.values) || {});
  const lastCountry = $derived(data.country);
  let kind = $derived(values.kind ?? '');
  let place = $derived(values.place ?? '');
  let country = $derived(values.country || lastCountry);
  let words = $derived(values.words ?? '');
  const described = (field: string, help?: string) => (errors[field] ? `${field}-error` : help);
</script>

{#snippet wrong(field: string)}
  {#if errors[field]}<p class="error" id="{field}-error" role="alert">{errors[field]}</p>{/if}
{/snippet}

<svelte:head><title>Instagram searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/instagram">Back to your companies</a></p>
  <h1>Instagram searches</h1>
  {#if errors.form ?? errors.search}<p class="error" role="alert">{errors.form ?? errors.search}</p>{/if}
  {#if form && 'began' in form && data.searches.some(search => search.running)}<p class="success" role="status">Searching for {form.began}. Companies show up when the search ends.</p>{/if}

  <form method="POST" action="?/add" class="card stack" {@attach submitting(on => (busy = on), error => (broken = error))}>
    <h2>New Instagram search</h2>
    <BrokenForm error={broken} />
    <label>
      Kind of company
      <input name="kind" required maxlength="80" placeholder="print shop" bind:value={kind} aria-invalid={errors.kind ? 'true' : undefined} aria-describedby={described('kind', 'kind-help')} />
    </label>
    {#if errors.kind}{@render wrong('kind')}{:else}<p class="muted" id="kind-help">Write it as companies there do, such as estamparia in Brazil.</p>{/if}
    <label>
      Place
      <input name="place" required maxlength="120" placeholder="Austin, TX" bind:value={place} aria-invalid={errors.place ? 'true' : undefined} aria-describedby={described('place')} />
    </label>
    {@render wrong('place')}
    <label>
      Country
      <select name="country" required bind:value={country} aria-invalid={errors.country ? 'true' : undefined} aria-describedby={described('country')}>
        <option value="">Pick a country</option>
        {#each data.countries as { id, label } (id)}<option value={id}>{label}</option>{/each}
      </select>
    </label>
    {@render wrong('country')}
    <label>
      Other words for it, one on each line
      <textarea name="words" rows="5" bind:value={words} aria-invalid={errors.words ? 'true' : undefined} aria-describedby={described('words', 'words-help')}></textarea>
    </label>
    {#if errors.words}{@render wrong('words')}{:else}<p class="muted" id="words-help">Up to {data.mostWords}. Each is searched on its own, so more words find more companies.</p>{/if}
    {#if form && 'suggested' in form}<p class="success" role="status">Claude suggested {form.suggested === 1 ? '1 word' : `${form.suggested} words`}. Edit them before you search.</p>{/if}
    {#if data.wordCredits !== null && data.left !== null}<p class="muted">Each word, with the kind of company as one, takes up to {data.wordCredits} credits. You have {count(data.left)} left. A search that fails takes none.</p>{/if}
    <!-- Enter in a field presses the form's first button. -->
    <div class="actions">
      <button class="primary" disabled={busy} onclick={() => (suggesting = false)}>Search</button>
      <button formaction="?/suggest" formnovalidate disabled={busy} onclick={() => (suggesting = true)}>{busy && suggesting ? 'Suggesting…' : 'Suggest words'}</button>
    </div>
  </form>

  <SavedMapSearches searches={data.searches} outcomeText={INSTAGRAM_OUTCOME_TEXT} listOf={search => companiesAddress({ status: 'new', search, contact: '', page: 1 })} bind:busy>
    {#snippet none()}<p>No Instagram searches yet.</p>{/snippet}
  </SavedMapSearches>
</main>

<style>
  .stack p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
