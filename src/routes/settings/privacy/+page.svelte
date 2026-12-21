<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state<'' | 'rename' | 'email' | 'delete'>('');
  const track = (which: 'rename' | 'email' | 'delete') => submitting(on => (busy = on ? which : ''));
</script>

<svelte:head><title>Privacy settings · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Privacy settings</h1>
  <p>See, correct, download or delete the data in your account. The <a href="/privacy">Privacy Policy</a> explains what ClientSearch keeps and why.</p>
  {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
  {#if !data.recentSignIn}
    <section class="card stack" aria-labelledby="recent-heading">
      <h2 id="recent-heading">Sign in again to download, change your email or delete</h2>
      <p>These need a sign-in from the last 15 minutes.{#if data.workspace !== null} You can still rename your workspace.{/if}</p>
      <form method="POST" action="/signout"><button>Sign out of {data.email} to sign in again</button></form>
    </section>
  {/if}

  <section class="card stack" aria-labelledby="data-heading">
    <h2 id="data-heading">Your data</h2>
    <p>A JSON file with your account, workspace and finds, which provider keys you saved and when (never the keys themselves), sign-in records, and the access and security logs about you.</p>
    {#if data.recentSignIn}<a class="button" href="/settings/privacy/export" download>Download my data</a>{/if}
  </section>

  {#if data.workspace !== null}
    <form method="POST" action="?/rename" class="card stack" {@attach track('rename')}>
      <h2>Workspace name</h2>
      {#if form?.renamed}<p class="success" role="status">Renamed to {form.renamed}.</p>{/if}
      <input type="hidden" name="workspace" value={data.workspace.id} />
      <label>Name <input name="name" maxlength="80" required value={form?.values?.name ?? data.workspace.name} aria-invalid={form?.errors?.name ? 'true' : undefined} aria-describedby={form?.errors?.name ? 'name-error' : undefined} /></label>
      {#if form?.errors?.name}<p class="error" id="name-error">{form.errors.name}</p>{/if}
      <button disabled={busy !== ''}>{busy === 'rename' ? 'Saving…' : 'Rename workspace'}</button>
    </form>
  {/if}

  <form method="POST" action="?/change_email" class="card stack" {@attach track('email')}>
    <h2>Email</h2>
    <p>Your email is {data.email}. We send a link to the new address; your email changes when you open it, and every device is signed out.</p>
    {#if form?.emailSent}
      <p class="success" role="status">We sent an email to {form.emailSent}. If the address is free to use, it holds a link that works once and expires in 1 hour.</p>
    {:else}
      <label>New email <input name="email" type="email" autocomplete="email" required disabled={!data.recentSignIn} value={form?.values?.email ?? ''} aria-invalid={form?.errors?.email ? 'true' : undefined} aria-describedby={form?.errors?.email ? 'email-error' : undefined} /></label>
      {#if form?.errors?.email}<p class="error" id="email-error">{form.errors.email}</p>{/if}
      <button disabled={busy !== '' || !data.recentSignIn}>{busy === 'email' ? 'Sending…' : 'Send link to new email'}</button>
    {/if}
  </form>

  <form method="POST" action="?/delete" class="card stack" {@attach track('delete')}>
    <h2>Delete account</h2>
    <p>This deletes your account, the workspace you own and its finds, and your sign-in records, and signs you out. It can’t be undone. The access log and the security log keep their entries about you until they are 6 months old, as the Privacy Policy explains.</p>
    <label>Type {data.email} to confirm <input name="confirm" autocomplete="off" required disabled={!data.recentSignIn} aria-invalid={form?.errors?.confirm ? 'true' : undefined} aria-describedby={form?.errors?.confirm ? 'confirm-error' : undefined} /></label>
    {#if form?.errors?.confirm}<p class="error" id="confirm-error">{form.errors.confirm}</p>{/if}
    <button class="danger" disabled={busy !== '' || !data.recentSignIn}>{busy === 'delete' ? 'Deleting…' : `Delete ${data.email} and its data`}</button>
  </form>
</main>
