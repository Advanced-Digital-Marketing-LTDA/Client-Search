<script lang="ts">
  import { submitting } from '#lib/forms.js';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { passkeyErrorMessage } from '#lib/passkey-answers.js';
  import { passkeySecondFactor } from '#lib/passkeys.js';
  let { data, form } = $props();
  let busy = $state<'' | 'totp' | 'recovery' | 'passkey'>('');
  let passkeyError = $state('');
  const next = $derived(page.url.searchParams.get('next'));
  const query = $derived(next === null ? '' : `&${new URLSearchParams({ next })}`);
  const track = (which: 'totp' | 'recovery') => submitting(on => (busy = on ? which : ''));
  async function usePasskey() {
    busy = 'passkey';
    passkeyError = '';
    try {
      await goto(await passkeySecondFactor(next ?? '/app'), { invalidateAll: true });
    } catch (error) {
      passkeyError = passkeyErrorMessage(error);
    } finally {
      busy = '';
    }
  }
</script>

<svelte:head><title>Two-factor sign-in · ClientSearch</title></svelte:head>

<main class="narrow">
  <h1>Confirm it’s you</h1>
  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}

  {#if data.factors.passkeys > 0}
    <section class="card stack">
      <h2>Passkey</h2>
      <button class="primary" type="button" onclick={usePasskey} disabled={busy !== ''}>{busy === 'passkey' ? 'Waiting for your passkey…' : 'Use my passkey'}</button>
      {#if passkeyError}<p class="error" role="alert">{passkeyError}</p>{/if}
    </section>
  {/if}

  {#if data.factors.totp}
    <form method="POST" action="?/totp{query}" class="card stack" {@attach track('totp')}>
      <h2>Authenticator app</h2>
      <label>6-digit code <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern={"[0-9]{6}"} maxlength="6" required /></label>
      {#if form?.errors?.code && busy === ''}<p class="error">{form.errors.code}</p>{/if}
      <button class="primary" disabled={busy !== ''}>{busy === 'totp' ? 'Checking…' : 'Confirm code'}</button>
    </form>
  {/if}

  <details class="card">
    <summary>Use a recovery code</summary>
    <form method="POST" action="?/recovery{query}" class="stack" {@attach track('recovery')}>
      <label>Recovery code <input name="code" autocomplete="off" required /></label>
      <button disabled={busy !== ''}>{busy === 'recovery' ? 'Checking…' : 'Use recovery code'}</button>
    </form>
  </details>

  <form method="POST" action="/signout"><button>Cancel and sign out</button></form>
</main>
