<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import FindProgress from '#lib/components/FindProgress.svelte';
  import FindReply from '#lib/components/FindReply.svelte';
  import { STATUS_NAMES } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';

  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const find = $derived(data.find);
  const did = $derived(form?.did && !broken ? { save: 'Saved. It stays until you unsave it.', unsave: 'Unsaved. The daily cleanup deletes it once 90 days have passed since ClientSearch first found it.', mark: 'Your changes are saved.', relevant: `Marked relevant. ${find.search} scores its next finds by it.`, irrelevant: `Marked not relevant. ${find.search} scores its next finds by it.` }[form.did] : undefined);
</script>

<svelte:head><title>{find.title ?? 'Find'} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>{find.title ?? find.summary}</h1>
  <section class="card stack" aria-label="The post">
    <FindFacts {find} now={data.now} />
    {#if find.title !== null}<p>{find.summary}</p>{/if}
    <p class="muted">{STATUS_NAMES[find.status]}{find.saved ? ' · Saved' : ''}{find.search ? ` · From ${find.search}` : ''}</p>
    <div class="actions">
      <a class="button primary" href={find.url} target="_blank" rel="noopener noreferrer nofollow">Open post on {find.site}</a>
      <form method="POST" action="?/{find.saved ? 'unsave' : 'save'}" {@attach submitting(on => (busy = on), error => (broken = error))}>
        <button disabled={busy}>{find.saved ? 'Unsave this find' : 'Save this find'}</button>
      </form>
    </div>
    {#if find.search}
      <form method="POST" class="actions" {@attach submitting(on => (busy = on), error => (broken = error))}>
        <span id="relevant">Is this what {find.search} looks for?</span>
        <button formaction="?/relevant" disabled={busy} aria-pressed={find.relevant === true} aria-describedby="relevant">Relevant</button>
        <button formaction="?/irrelevant" disabled={busy} aria-pressed={find.relevant === false} aria-describedby="relevant">Not relevant</button>
      </form>
    {/if}
  </section>

  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
  <BrokenForm error={broken} />
  {#if did}<p class="success" role="status">{did}</p>{/if}

  {#key find.id}
    <FindReply reply={find.reply ?? form?.reply} pastWork={data.pastWork} credits={data.replyCredits} />
    <FindProgress {find} typed={form?.values} errors={form?.errors ?? {}} {busy} submitted={submitting(on => (busy = on), error => (broken = error))} />
  {/key}
</main>

<style>
  h1 { font-size: 1.5rem; overflow-wrap: anywhere; }
  .stack > p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  #relevant { flex-basis: 100%; }
</style>
