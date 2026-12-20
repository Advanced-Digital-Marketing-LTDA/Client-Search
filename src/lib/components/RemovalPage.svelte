<script lang="ts">
  import { submitting } from '#lib/forms.js';
  import type { RemovalText } from '#lib/removal-text.js';

  interface Props {
    text: RemovalText;
    form: { removed?: { kind: 'url' | 'handle'; alreadyListed: boolean }; errors?: Record<string, string>; values?: Record<string, string> } | null;
  }
  let { text, form }: Props = $props();
  let busy = $state(false);
</script>

<svelte:head><title>{text.title} · ClientSearch</title></svelte:head>

<main class="narrow" lang={text.lang}>
  <p><a href={text.otherLanguage.href} lang={text.otherLanguage.lang} hreflang={text.otherLanguage.lang}>{text.otherLanguage.label}</a></p>
  <h1>{text.title}</h1>
  <p>{text.intro}</p>
  <p>{text.howItWorks}</p>
  <p class="muted">{text.hashOnly}</p>
  {#if form?.removed}
    <p class="card success" role="status">{form.removed.alreadyListed ? text.alreadyListed : form.removed.kind === 'url' ? text.urlRequested : text.handleRequested}</p>
  {:else}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <label>{text.label} <input name="target" type="text" maxlength="2048" required autocomplete="off" aria-describedby="target-hint" value={form?.values?.target ?? ''} /></label>
      <p id="target-hint" class="muted">{text.hint}</p>
      {#if form?.errors?.target}<p class="error">{form.errors.target}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? text.busy : text.submit}</button>
    </form>
  {/if}
</main>
