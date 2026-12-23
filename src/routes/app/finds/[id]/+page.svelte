<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import FindDone from '#lib/components/FindDone.svelte';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import FindProgress from '#lib/components/FindProgress.svelte';
  import FindReply from '#lib/components/FindReply.svelte';
  import RelevantChoice from '#lib/components/RelevantChoice.svelte';
  import { DONE } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';

  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const find = $derived(data.find);
  const did = $derived(form?.did && !broken ? { ...DONE, mark: 'Your changes are saved.', done: 'Marked done. The find stays until you undo that.', undo: 'Not done any more. Unless you saved the find, the daily cleanup deletes it once 90 days have passed since ClientSearch first found it.', relevant: `Marked relevant. ${find.search} scores its next finds by it.`, irrelevant: `Marked not relevant. ${find.search} scores its next finds by it.` }[form.did] : undefined);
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
    {#if find.search}
      <form method="POST" class="stack" {@attach submitting(on => (busy = on), error => (broken = error))}>
        <span id="relevant">Is this what {find.search} looks for?</span>
        <RelevantChoice labelledby="relevant" relevant={find.relevant} button={relevant => ({ formaction: relevant ? '?/relevant' : '?/irrelevant', disabled: busy })} />
      </form>
    {/if}
  </section>

  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
  <BrokenForm error={broken} />
  {#if did}<p class="success" role="status">{did}</p>{/if}

  {#key find.id}
    {#if data.lock}
      <section class="card stack" aria-labelledby="lock-title">
        <h2 id="lock-title">Locked by stealth mode</h2>
        <p>You have done {data.lock.ordinary} of the {data.lock.ratio} ordinary interactions that go before a sales reply in {data.lock.name}. The reply idea opens once you have done them all.</p>
        <p><a class="button" href="/app/communities/{data.lock.id}">Find posts to answer in {data.lock.name}</a></p>
      </section>
    {:else}
      <FindReply reply={find.reply ?? form?.reply} pastWork={data.pastWork} credits={data.replyCredits} />
    {/if}
    <FindDone {find} clients={data.clients} now={data.now} typed={form?.values} errors={form?.errors ?? {}} {busy} submitted={submitting(on => (busy = on), error => (broken = error))} />
    <FindProgress {find} typed={form?.values} errors={form?.errors ?? {}} {busy} submitted={submitting(on => (busy = on), error => (broken = error))} />
  {/key}
</main>

<style>
  h1 { font-size: 1.5rem; overflow-wrap: anywhere; }
  section p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
