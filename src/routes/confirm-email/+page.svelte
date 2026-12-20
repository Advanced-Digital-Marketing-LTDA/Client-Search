<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  const linkError = $derived(form?.errors?.form ?? form?.errors?.token ?? (data.token === '' ? 'This link has no token. Ask for a new one in your privacy settings.' : undefined));
</script>

<svelte:head><title>Confirm your new email · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Confirm your new email</h1>
  {#if linkError}
    <p class="error" role="alert">{linkError}</p>
    <p><a class="button" href="/settings/privacy">Go to privacy settings</a></p>
  {:else}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <input type="hidden" name="token" value={data.token} />
      <p>Your account’s email changes to this address, and every device is signed out. Sign in again with the new email.</p>
      <button class="primary" disabled={busy}>{busy ? 'Changing…' : 'Use this email'}</button>
    </form>
  {/if}
</main>
