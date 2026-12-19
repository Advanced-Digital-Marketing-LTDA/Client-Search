<script lang="ts">
  import { submitting } from '#lib/forms.js';
  import { passkeyErrorMessage } from '#lib/passkey-answers.js';
  import { addPasskey } from '#lib/passkeys.js';
  let { data, form } = $props();
  let busy = $state('');
  let passkeyName = $state('');
  let passkeyError = $state('');
  let passkeyAddedForm = $state<HTMLFormElement>();
  const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });
  const track = (which: string) => submitting(on => (busy = on ? which : ''));
  async function registerPasskey() {
    busy = 'passkey_add';
    passkeyError = '';
    try {
      await addPasskey(passkeyName.trim() || 'Passkey');
      passkeyName = '';
      passkeyAddedForm?.requestSubmit();
    } catch (error) {
      passkeyError = passkeyErrorMessage(error);
    } finally {
      busy = '';
    }
  }
</script>

<svelte:head><title>Security settings · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Security settings</h1>
  {#if data.required}
    <p class="card error" role="alert">Admins must use two-factor sign-in. Add an authenticator app or a passkey to continue.</p>
  {/if}
  {#if !data.recentSignIn}
    <section class="card stack" aria-labelledby="recent-heading">
      <h2 id="recent-heading">Sign in again to make changes</h2>
      <p>Changes to two-factor sign-in need a sign-in from the last 15 minutes. You can still sign out of other devices.</p>
      <form method="POST" action="/signout"><button>Sign out of {data.email} to sign in again</button></form>
    </section>
  {/if}
  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}

  {#if form?.recoveryCodes}
    <section class="card stack" aria-labelledby="codes-heading">
      <h2 id="codes-heading">Your recovery codes</h2>
      <p>Each code signs you in once if you lose your phone or passkey. Save them somewhere safe now: they are not shown again.</p>
      <ul class="codes" aria-label="Recovery codes">{#each form.recoveryCodes as code (code)}<li><code>{code}</code></li>{/each}</ul>
    </section>
  {/if}

  <section class="card stack" aria-labelledby="totp-heading">
    <h2 id="totp-heading">Authenticator app</h2>
    {#if data.factors.totp}
      <p class="success">On. Sign-in asks for a code from your app.</p>
      <form method="POST" action="?/totp_remove" {@attach track('totp_remove')}><button disabled={busy !== ''}>Remove authenticator app</button></form>
    {:else if data.pendingTotp}
      <p>Scan this with your authenticator app, or type the key, then enter the code it shows.</p>
      <img src={data.pendingTotp.qr} width="240" height="240" alt="QR code for your authenticator app" />
      <p>Key: <code data-testid="totp-secret">{data.pendingTotp.secret}</code></p>
      <form method="POST" action="?/totp_confirm" class="stack" {@attach track('totp_confirm')}>
        <label>6-digit code <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern={"[0-9]{6}"} maxlength="6" required /></label>
        {#if form?.errors?.code}<p class="error">{form.errors.code}</p>{/if}
        <button class="primary" disabled={busy !== ''}>{busy === 'totp_confirm' ? 'Checking…' : 'Turn on authenticator app'}</button>
      </form>
    {:else}
      <p class="muted">Off. Use an app such as Google Authenticator, 1Password or Authy for a code at each sign-in.</p>
      <form method="POST" action="?/totp_start" {@attach track('totp_start')}><button disabled={busy !== ''}>Set up authenticator app</button></form>
    {/if}
  </section>

  <section class="card stack" aria-labelledby="passkey-heading">
    <h2 id="passkey-heading">Passkeys</h2>
    {#each data.passkeys as key (key.id)}
      <form method="POST" action="?/passkey_remove" class="row" {@attach track(`remove_${key.id}`)}>
        <input type="hidden" name="id" value={key.id} />
        <span><strong>{key.name}</strong> <span class="muted">added {dateFormat.format(new Date(key.createdAt))}{key.lastUsedAt ? `, last used ${dateFormat.format(new Date(key.lastUsedAt))}` : ', not used yet'}</span></span>
        <button disabled={busy !== ''}>Remove passkey {key.name}</button>
      </form>
    {:else}
      <p class="muted">No passkeys. A passkey uses your fingerprint, face or security key at each sign-in.</p>
    {/each}
    <label>Name for the new passkey <input bind:value={passkeyName} maxlength="60" placeholder="Work laptop" /></label>
    <button type="button" onclick={registerPasskey} disabled={busy !== ''}>{busy === 'passkey_add' ? 'Waiting for your passkey…' : 'Add a passkey'}</button>
    {#if passkeyError}<p class="error" role="alert">{passkeyError}</p>{/if}
    <form method="POST" action="?/passkey_added" bind:this={passkeyAddedForm} {@attach submitting(() => {})} hidden></form>
  </section>

  <section class="card stack" aria-labelledby="recovery-heading">
    <h2 id="recovery-heading">Recovery codes</h2>
    <p class="muted">{data.recoveryCodesLeft} unused {data.recoveryCodesLeft === 1 ? 'code' : 'codes'}.</p>
    <form method="POST" action="?/recovery_create" {@attach track('recovery_create')}><button disabled={busy !== ''}>Make new recovery codes</button></form>
  </section>

  <section class="card stack" aria-labelledby="sessions-heading">
    <h2 id="sessions-heading">Devices</h2>
    {#if form?.signedOutOthers !== undefined}<p class="success" role="status">Signed out of {form.signedOutOthers} other {form.signedOutOthers === 1 ? 'device' : 'devices'}.</p>{/if}
    <form method="POST" action="?/signout_everywhere" {@attach track('signout')}><button disabled={busy !== ''}>Sign out of every other device</button></form>
  </section>
</main>

<style>
  .codes { columns: 2; font-size: 1.05rem; }
  .row { display: flex; gap: 1rem; align-items: center; justify-content: space-between; flex-wrap: wrap; }
</style>
