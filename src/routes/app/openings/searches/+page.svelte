<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import SavedMapSearches from '#lib/components/SavedMapSearches.svelte';
  import { submitting } from '#lib/forms.js';
  import { openingsAddress, OPENINGS_OUTCOME_TEXT } from '#lib/map.js';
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
  let businessTypes = $derived(values.businessTypes ?? '');
  const described = (field: string, help?: string) => (errors[field] ? `${field}-error` : help);
</script>

{#snippet wrong(field: string)}
  {#if errors[field]}<p class="error" id="{field}-error" role="alert">{errors[field]}</p>{/if}
{/snippet}

<svelte:head><title>Job searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/openings">Back to your job openings</a></p>
  <h1>Job searches</h1>
  {#if errors.form ?? errors.search}<p class="error" role="alert">{errors.form ?? errors.search}</p>{/if}
  {#if form && 'began' in form && data.searches.some(search => search.running)}<p class="success" role="status">Searching for {form.began}. Openings show up when the search ends.</p>{/if}

  <form method="POST" action="?/add" class="card stack" {@attach submitting(on => (busy = on), error => (broken = error))}>
    <h2>New job search</h2>
    <BrokenForm error={broken} />
    <label>
      Service you offer
      <input name="kind" required maxlength="80" placeholder="web design" bind:value={kind} aria-invalid={errors.kind ? 'true' : undefined} aria-describedby={described('kind', 'kind-help')} />
    </label>
    {#if errors.kind}{@render wrong('kind')}{:else}<p class="muted" id="kind-help">Claude keeps only openings for this work that a freelancer, a contractor or an agency can take.</p>{/if}
    <label>
      Types of business, one on each line
      <textarea name="businessTypes" rows="3" placeholder={'dental clinic\nbrewery'} bind:value={businessTypes} aria-invalid={errors.businessTypes ? 'true' : undefined} aria-describedby={described('businessTypes', 'businessTypes-help')}></textarea>
    </label>
    {#if errors.businessTypes}{@render wrong('businessTypes')}{:else}<p class="muted" id="businessTypes-help">Up to {data.mostTypes}. Leave it empty for any business.</p>{/if}
    <label>
      Place
      <input name="place" required maxlength="120" placeholder="Austin, TX" bind:value={place} aria-invalid={errors.place ? 'true' : undefined} aria-describedby={described('place', 'place-help')} />
    </label>
    {#if errors.place}{@render wrong('place')}{:else}<p class="muted" id="place-help">Remote work that can be done from there counts too.</p>{/if}
    <label>
      Country
      <select name="country" required bind:value={country} aria-invalid={errors.country ? 'true' : undefined} aria-describedby={described('country')}>
        <option value="">Pick a country</option>
        {#each data.countries as { id, label } (id)}<option value={id}>{label}</option>{/each}
      </select>
    </label>
    {@render wrong('country')}
    <label>
      Searches of Google Jobs, one on each line
      <textarea name="words" rows="5" required placeholder="freelance web designer jobs" bind:value={words} aria-invalid={errors.words ? 'true' : undefined} aria-describedby={described('words', 'words-help')}></textarea>
    </label>
    {#if errors.words}{@render wrong('words')}{:else}<p class="muted" id="words-help">Up to {data.mostSearches}. Name the role and the kind of contract, without the place or the types of business: Google Jobs shows nothing for longer searches.</p>{/if}
    {#if form && 'suggested' in form}<p class="success" role="status">Claude suggested {form.suggested === 1 ? '1 search' : `${form.suggested} searches`}. Edit them before you search.</p>{/if}
    {#if data.searchCredits !== null && data.left !== null}<p class="muted">Each line takes up to {data.searchCredits} credits. You have {count(data.left)} left. A job search that fails takes none.</p>{/if}
    <!-- Enter in a field presses the form's first button. -->
    <div class="actions">
      <button class="primary" disabled={busy} onclick={() => (suggesting = false)}>Search</button>
      <button formaction="?/suggest" formnovalidate disabled={busy} onclick={() => (suggesting = true)}>{busy && suggesting ? 'Suggesting…' : 'Suggest searches'}</button>
    </div>
  </form>

  <SavedMapSearches searches={data.searches} outcomeText={OPENINGS_OUTCOME_TEXT} listOf={search => openingsAddress({ status: 'new', search, hires: '', page: 1 })} finds={{ one: 'opening', many: 'openings', words: 'Searched for' }} bind:busy>
    {#snippet none()}<p>No job searches yet.</p>{/snippet}
  </SavedMapSearches>
</main>

<style>
  .stack p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
