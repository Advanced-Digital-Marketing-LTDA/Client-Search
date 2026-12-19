<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Sign in with your link · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Sign in with your link</h1>
  {#if form?.errors?.form || form?.errors?.token || data.token === ''}
    <p class="error" role="alert">{form?.errors?.form ?? form?.errors?.token ?? 'This link has no token. Request a new one.'}</p>
    <p><a class="button" href="/signin">Request a new link</a></p>
  {:else}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <input type="hidden" name="token" value={data.token} />
      <p>Continue to sign in to ClientSearch on this device.</p>
      <button class="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in to ClientSearch'}</button>
    </form>
  {/if}
</main>
