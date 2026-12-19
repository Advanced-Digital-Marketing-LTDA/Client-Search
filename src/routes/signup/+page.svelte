<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Create an account · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Create an account</h1>
  {#if form?.sent}
    <p class="card success" role="status">Check {form.sent} for a link to confirm your email. It expires in 24 hours.</p>
  {:else}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <label>Email <input name="email" type="email" autocomplete="email" required value={form?.values?.email ?? ''} /></label>
      {#if form?.errors?.email}<p class="error">{form.errors.email}</p>{/if}
      <label>Password <input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required aria-describedby="password-hint" /></label>
      <p id="password-hint" class="muted">At least 12 characters.</p>
      {#if form?.errors?.password}<p class="error">{form.errors.password}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
    </form>
  {/if}
  <p>Have an account? <a href="/signin">Sign in</a>.</p>
</main>
