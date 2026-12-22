<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import FindProgress from '#lib/components/FindProgress.svelte';
  import { DONE } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';

  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const find = $derived(data.find);
  const did = $derived(form?.did && !broken ? { ...DONE, mark: 'Your changes are saved.' }[form.did] : undefined);
</script>

<svelte:head><title>{find.title ?? 'Find'} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>{find.title ?? find.summary}</h1>
  <section class="card stack" aria-label="The post">
    <FindFacts {find} now={data.now} />
    <div class="actions">
      <a class="button primary" href={find.url} target="_blank" rel="noopener noreferrer nofollow">Open post on {find.site}</a>
      <form method="POST" action={find.saved ? '?/unsave' : '?/save'} {@attach submitting(on => (busy = on), error => (broken = error))}>
        <button disabled={busy}>{find.saved ? 'Unsave this find' : 'Save this find'}</button>
      </form>
    </div>
  </section>

  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
  <BrokenForm error={broken} />
  {#if did}<p class="success" role="status">{did}</p>{/if}

  {#key find.id}
    <FindProgress {find} typed={form?.values} errors={form?.errors ?? {}} {busy} submitted={submitting(on => (busy = on), error => (broken = error))} />
  {/key}
</main>

<style>
  h1 { font-size: 1.5rem; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
