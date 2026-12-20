<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Accept the terms · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>{data.accepted ? 'The terms have changed' : 'Before you start'}</h1>
  <p>
    {#if data.accepted}
      The Terms of Service and the Privacy Policy changed on {data.version}. Read them and accept the new version to keep using ClientSearch.
    {:else}
      Read the Terms of Service and the Privacy Policy, then confirm below to use ClientSearch.
    {/if}
  </p>
  <p><a href="/terms" target="_blank" rel="noopener">Terms of Service</a> · <a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a> · <a href="/pt/termos" target="_blank" rel="noopener" lang="pt-BR">Termos de Uso</a> · <a href="/pt/privacidade" target="_blank" rel="noopener" lang="pt-BR">Política de Privacidade</a></p>
  <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="next" value={data.next} />
    <input type="hidden" name="version" value={data.version} />
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    <label class="check"><input type="checkbox" name="adult" required checked={form?.values?.adult === 'on'} /> I am 18 or older.</label>
    {#if form?.errors?.adult}<p class="error">{form.errors.adult}</p>{/if}
    <label class="check"><input type="checkbox" name="accept" required checked={form?.values?.accept === 'on'} /> I accept the Terms of Service and I have read the Privacy Policy (version {data.version}).</label>
    {#if form?.errors?.accept}<p class="error">{form.errors.accept}</p>{/if}
    <button class="primary" disabled={busy}>{busy ? 'Saving…' : 'Accept and continue'}</button>
  </form>
  <p>If you don’t accept, you can still download your data or delete your account in <a href="/settings/privacy">Privacy settings</a>.</p>
  <form method="POST" action="/signout">
    <button>Sign out without accepting</button>
  </form>
</main>

<style>
  .check { display: flex; gap: .6rem; align-items: flex-start; font-weight: 400; }
  .check input { width: auto; margin-top: .25rem; }
</style>
