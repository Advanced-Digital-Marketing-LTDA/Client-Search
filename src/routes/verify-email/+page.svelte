<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  const linkError = $derived(form?.errors?.form ?? form?.errors?.token ?? (data.token === '' ? 'This link has no token. Sign in to get a new one.' : undefined));
</script>

<svelte:head><title>Confirm your email · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Confirm your email</h1>
  {#if form?.confirmed}
    <p class="success" role="status">Your email is confirmed.</p>
    <p><a class="button primary" href="/signin">Sign in</a></p>
  {:else if linkError}
    <p class="error" role="alert">{linkError}</p>
    <p><a class="button" href="/signin">Go to sign in</a></p>
  {:else}
    <form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
      <input type="hidden" name="token" value={data.token} />
      <label>The password you chose when you signed up <input name="password" type="password" autocomplete="current-password" required /></label>
      {#if form?.errors?.password}<p class="error" role="alert">{form.errors.password}</p>{/if}
      <button class="primary" disabled={busy}>{busy ? 'Confirming…' : 'Confirm my email'}</button>
    </form>
    <p class="muted">Didn’t create this account? Ignore the email, or <a href="/signin">sign in with an email link</a>.</p>
  {/if}
</main>
