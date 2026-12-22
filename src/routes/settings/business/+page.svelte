<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import RefusedFields from '#lib/components/RefusedFields.svelte';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state<'' | 'save' | 'delete'>('');
  let broken = $state<App.Error | null>(null);
  let confirming = $state(false);
  /** Whether the user called a delete off, so its button takes the focus back. */
  let kept = $state(false);
  const EMPTY = { industry: '', services: '', rates: '', area: '', portfolio: '' };
  /** What a refused save typed, else what is saved. */
  const values = $derived({ ...EMPTY, ...data.business, ...form?.values });
  const errors: Record<string, string> = $derived(form?.errors ?? {});
  /** Follows a delete, and puts its question away once it is answered. */
  const asked = (on: boolean) => {
    busy = on ? 'delete' : '';
    confirming = on;
  };
  const describedBy = (name: string) => ({ 'aria-invalid': errors[name] ? ('true' as const) : undefined, 'aria-describedby': errors[name] ? `${name}-hint ${name}-error` : `${name}-hint` });
</script>

{#snippet field(name: keyof typeof EMPTY, label: string, hint: string, limits: { required?: boolean; maxlength?: number }, rows = 0)}
  <div class="field">
    <label>
      {label}
      {#if rows > 0}<textarea {name} {rows} {...limits} {...describedBy(name)} value={values[name]}></textarea>{:else}<input {name} {...limits} {...describedBy(name)} value={values[name]} />{/if}
    </label>
    <p class="muted" id="{name}-hint">{hint}</p>
    {#if errors[name]}<p class="error" id="{name}-error">{errors[name]}</p>{/if}
  </div>
{/snippet}

<svelte:head><title>Business profile · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Business profile</h1>
  {#if !data.owner}
    <p class="card">Only the workspace’s owner can see and change its business profile.</p>
  {:else}
    <p>Claude reads this when it drafts your search phrases, scores what your searches find and writes reply ideas.</p>
    {#if errors.form}<p class="error" role="alert">{errors.form}</p>{/if}
    <RefusedFields {errors} besides={['form']} refused="Your business profile was not saved" />
    <BrokenForm error={broken} />
    {#if form?.saved && !broken}<p class="success" role="status">Saved. <a href="/app/searches/new">Build a search</a></p>{/if}
    {#if form?.deleted && !broken}<p class="success" role="status">Deleted. Your searches now run on their offers alone.</p>{/if}
    <form method="POST" action="?/save" class="card stack" {@attach submitting(on => (busy = on ? 'save' : ''), error => (broken = error))}>
      {@render field('industry', 'Industry', 'Such as custom pool building, web development or fashion design.', { required: true, maxlength: 100 })}
      {@render field('services', 'Services you offer', 'Everything you take on. Each search then has an offer of its own.', { required: true, maxlength: 500 }, 3)}
      {@render field('area', 'Where you work (optional)', 'A city, a region, or remote.', { maxlength: 200 })}
      {@render field('rates', 'Rates (optional)', 'Such as $90 an hour, or projects from $5,000. Used to score budgets. Reply ideas never name a price.', { maxlength: 200 })}
      {@render field('portfolio', 'Links to past work (optional)', 'One on each line, at most 10. Claude is told that you have work to show, never the links.', {}, 3)}
      <button class="primary" disabled={busy !== ''}>{busy === 'save' ? 'Saving…' : 'Save business profile'}</button>
    </form>
    {#if data.business}
      <form method="POST" action="?/delete" class="stack" {@attach submitting(asked, error => (broken = error))}>
        {#if confirming}
          <p tabindex="-1" {@attach focused}>Delete everything in your business profile?</p>
          <button class="danger" disabled={busy !== ''}>{busy === 'delete' ? 'Deleting…' : 'Yes, delete business profile'}</button>
          <button type="button" onclick={() => ([confirming, kept] = [false, true])}>Keep business profile</button>
        {:else}
          <button type="button" class="danger" {@attach kept && focused} onclick={() => (confirming = true)}>Delete business profile</button>
        {/if}
      </form>
    {/if}
  {/if}
</main>

<style>
  .field { display: grid; gap: .35rem; }
  .field p { margin: 0; }
  textarea { resize: vertical; }
</style>
