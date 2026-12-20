<script lang="ts">
  import { submitting } from '#lib/forms.js';
  import { page } from '$app/state';
  let { data, form } = $props();
  let busy = $state<'' | 'password' | 'link'>('');
  const next = $derived(page.url.searchParams.get('next'));
  const query = $derived(next === null ? '' : `&${new URLSearchParams({ next })}`);
  const notices: Record<string, string> = {
    reset: 'Your password was changed and every device was signed out. Sign in with the new password.',
    restart: 'Too many wrong second-factor attempts. Sign in again.',
    signed_out: 'You are signed out.',
    deleted: 'Your account and its data were deleted.',
    email_changed: 'Your email was changed and every device was signed out. Sign in with the new email.'
  };
  const track = (which: 'password' | 'link') => submitting(on => (busy = on ? which : ''));
</script>

<svelte:head><title>Sign in · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Sign in</h1>
  {#if data.notice && notices[data.notice]}<p class="card" role="status">{notices[data.notice]}</p>{/if}

  <form method="POST" action="?/password{query}" {@attach track('password')} class="card stack">
    <h2>With your password</h2>
    <label>Email <input name="email" type="email" autocomplete="username" required value={form?.values?.email ?? ''} /></label>
    {#if form?.errors?.email && !form?.sent}<p class="error">{form.errors.email}</p>{/if}
    <label>Password <input name="password" type="password" autocomplete="current-password" required /></label>
    {#if form?.errors?.password}<p class="error">{form.errors.password}</p>{/if}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    <button class="primary" disabled={busy !== ''}>{busy === 'password' ? 'Signing in…' : 'Sign in with password'}</button>
    <a href="/reset-password">Forgot your password?</a>
  </form>

  <form method="POST" action="?/link{query}" {@attach track('link')} class="card stack">
    <h2>With an email link</h2>
    {#if form?.sent}
      <p role="status" class="success">Check {form.sent} for a sign-in link. It works once and expires in 15 minutes.</p>
    {:else}
      <p class="muted">We email you a link that signs you in, and creates your account if you don’t have one.</p>
      <label>Email <input name="email" type="email" autocomplete="email" required /></label>
      <button disabled={busy !== ''}>{busy === 'link' ? 'Sending…' : 'Email me a sign-in link'}</button>
    {/if}
  </form>

  <p>New here? <a href="/signup">Create an account with a password</a>.</p>
</main>
