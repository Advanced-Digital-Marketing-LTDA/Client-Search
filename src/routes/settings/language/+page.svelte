<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const errors: Record<string, string> = $derived(form?.errors ?? {});
</script>

<svelte:head><title>Search language · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Search language</h1>
  {#if !data.owner}
    <p class="card">Only the workspace’s owner can see and change its search language.</p>
  {:else}
    <p>Each new search looks for posts in this language. You can pick another on the search itself.</p>
    {#if errors.form}<p class="error" role="alert">{errors.form}</p>{/if}
    <BrokenForm error={broken} />
    {#if form?.saved && !broken}<p class="success" role="status">Saved. <a href="/app/searches/new">Build a search</a></p>{/if}
    <form method="POST" action="?/save" class="card stack" {@attach submitting(on => (busy = on), error => (broken = error))}>
      <label>
        Language to search in
        <select name="language" value={data.language} aria-invalid={errors.language ? 'true' : undefined} aria-describedby={errors.language ? 'language-hint language-error' : 'language-hint'}>
          {#each data.languages as each (each.id)}<option value={each.id}>{each.label}</option>{/each}
        </select>
      </label>
      <p class="muted" id="language-hint">Searches you saved before keep their language. Edit one to change it.</p>
      {#if errors.language}<p class="error" id="language-error" role="alert">{errors.language}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? 'Saving…' : 'Save search language'}</button>
    </form>
  {/if}
</main>
