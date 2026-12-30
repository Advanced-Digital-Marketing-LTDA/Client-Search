<script lang="ts">
  import SavedMapSearches from '#lib/components/SavedMapSearches.svelte';
  import WordSearchForm from '#lib/components/WordSearchForm.svelte';
  import { openingsAddress, OPENINGS_OUTCOME_TEXT } from '#lib/map.js';
  import { count } from '#lib/text.js';

  let { data, form } = $props();
  let busy = $state(false);
  // Tried on Google Jobs in December 2026. Small changes matter: "remote freelance web designer jobs" and "white label seo jobs" found nothing.
  const examples = [
    'remote freelance web design jobs',
    'remote freelance web developer jobs',
    'remote freelance seo jobs',
    'remote freelance digital marketing jobs',
    'remote freelance social media manager jobs',
    'remote freelance graphic designer jobs',
    'remote freelance copywriter jobs',
    'white label marketing agency jobs remote'
  ];
  const errors = $derived<Record<string, string>>(form?.errors ?? {});
</script>

<svelte:head><title>Job searches · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/openings">Back to your job openings</a></p>
  <h1>Job searches</h1>
  {#if errors.form ?? errors.search}<p class="error" role="alert">{errors.form ?? errors.search}</p>{/if}
  {#if form && 'began' in form && data.searches.some(search => search.running)}<p class="success" role="status">Searching for {form.began}. Openings show up when the search ends.</p>{/if}

  <WordSearchForm
    title="New job search"
    {data}
    {form}
    kind={{ label: 'Service you offer', placeholder: 'web design', help: 'Claude keeps only openings for this work that is remote and that a freelancer or an agency can take, white label work included. It leaves out jobs for employees and contract positions.' }}
    typesHelp="Up to {data.mostTypes}. Leave it empty for any business."
    asksPlace={false}
    words={{ label: 'Searches of Google Jobs, one on each line', placeholder: 'remote freelance web design jobs', help: `Up to ${data.mostSearches}. Name the work with remote and freelance, or white label. Leave out places and types of business, since Google Jobs then shows nothing. If a search finds nothing, change its words or their order.`, one: 'search', many: 'searches', required: true, examples }}
    bind:busy
  >
    {#snippet credits()}{#if data.searchCredits !== null && data.left !== null}<p class="muted">Each line takes up to {data.searchCredits} credits. You have {count(data.left)} left. A job search that fails takes none.</p>{/if}{/snippet}
  </WordSearchForm>

  <SavedMapSearches searches={data.searches} outcomeText={OPENINGS_OUTCOME_TEXT} listOf={search => openingsAddress({ status: 'new', search, hires: '', page: 1 })} finds={{ one: 'opening', many: 'openings', words: 'Searched for' }} bind:busy>
    {#snippet none()}<p>No job searches yet.</p>{/snippet}
  </SavedMapSearches>
</main>
