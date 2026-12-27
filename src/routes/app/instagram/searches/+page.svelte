<script lang="ts">
  import SavedMapSearches from '#lib/components/SavedMapSearches.svelte';
  import WordSearchForm from '#lib/components/WordSearchForm.svelte';
  import { companiesAddress, INSTAGRAM_OUTCOME_TEXT } from '#lib/map.js';
  import { count } from '#lib/text.js';

  let { data, form } = $props();
  let busy = $state(false);
  const errors = $derived<Record<string, string>>(form?.errors ?? {});
</script>

<svelte:head><title>Instagram searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/instagram">Back to your companies</a></p>
  <h1>Instagram searches</h1>
  {#if errors.form ?? errors.search}<p class="error" role="alert">{errors.form ?? errors.search}</p>{/if}
  {#if form && 'began' in form && data.searches.some(search => search.running)}<p class="success" role="status">Searching for {form.began}. Companies show up when the search ends.</p>{/if}

  <WordSearchForm
    title="New Instagram search"
    {data}
    {form}
    kind={{ label: 'Kind of company', placeholder: 'print shop', help: 'Write it as companies there do, such as estamparia in Brazil.' }}
    words={{ label: 'Other words for it, one on each line', help: `Up to ${data.mostWords}. Each is searched on its own, so more words find more companies.`, one: 'word', many: 'words' }}
    bind:busy
  >
    {#snippet credits()}{#if data.wordCredits !== null && data.left !== null}<p class="muted">Each word, with the kind of company as one, takes up to {data.wordCredits} credits. You have {count(data.left)} left. A search that fails takes none.</p>{/if}{/snippet}
  </WordSearchForm>

  <SavedMapSearches searches={data.searches} outcomeText={INSTAGRAM_OUTCOME_TEXT} listOf={search => companiesAddress({ status: 'new', search, contact: '', page: 1 })} bind:busy>
    {#snippet none()}<p>No Instagram searches yet.</p>{/snippet}
  </SavedMapSearches>
</main>
