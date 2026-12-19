<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Choose a new password · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Choose a new password</h1>
  {#if form?.errors?.form || form?.errors?.token || data.token === ''}
    <p class="error" role="alert">{form?.errors?.form ?? form?.errors?.token ?? 'This link has no token. Request a new one.'}</p>
    <p><a class="button" href="/reset-password">Request a new link</a></p>
  {:else}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <input type="hidden" name="token" value={data.token} />
      <label>New password <input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required aria-describedby="password-hint" /></label>
      <p id="password-hint" class="muted">At least 12 characters. Every device signed in to your account will be signed out.</p>
      {#if form?.errors?.password}<p class="error">{form.errors.password}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? 'Saving…' : 'Save new password'}</button>
    </form>
  {/if}
</main>
