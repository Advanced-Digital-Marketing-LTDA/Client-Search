<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Confirm your email · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Confirm your email</h1>
  {#if form?.confirmed}
    <p class="success" role="status">Your email is confirmed.</p>
    <p><a class="button primary" href="/signin">Sign in</a></p>
  {:else if form?.errors?.form || form?.errors?.token || data.token === ''}
    <p class="error" role="alert">{form?.errors?.form ?? form?.errors?.token ?? 'This link has no token. Sign in to get a new one.'}</p>
    <p><a class="button" href="/signin">Go to sign in</a></p>
  {:else}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <input type="hidden" name="token" value={data.token} />
      <button class="primary" disabled={busy}>{busy ? 'Confirming…' : 'Confirm my email'}</button>
    </form>
  {/if}
</main>
