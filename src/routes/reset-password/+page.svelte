<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Reset your password · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Reset your password</h1>
  {#if form?.sent}
    <p class="card success" role="status">If {form.sent} has an account, we sent it a link to choose a new password. It expires in 30 minutes.</p>
  {:else}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <label>Email <input name="email" type="email" autocomplete="email" required value={form?.values?.email ?? ''} /></label>
      {#if form?.errors?.email}<p class="error">{form.errors.email}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? 'Sending…' : 'Email me a reset link'}</button>
    </form>
  {/if}
  <p><a href="/signin">Back to sign in</a></p>
</main>
