<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
</script>

<svelte:head><title>Removal requests · ClientSearch</title></svelte:head>

<main class="stack">
  <h1>Removal requests</h1>
  <p>People ask on the public removal page to keep a post or handle out of ClientSearch. Confirm a request to delete the post from every workspace, saved copies included, and keep only its hash. Reject one that is not genuine to take it off the list.</p>
  {#if form?.confirmed}<p class="card success" role="status">Confirmed. {form.confirmed.findsDeleted} {form.confirmed.findsDeleted === 1 ? 'find' : 'finds'} deleted.</p>{/if}
  {#if form?.rejected}<p class="card success" role="status">Rejected. The request is off the list.</p>{/if}
  {#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.hash}</p>{/if}
  {#if data.pending.length === 0}
    <p class="card" role="status">No requests are waiting.</p>
  {:else}
    <table>
      <thead><tr><th scope="col">Requested</th><th scope="col">Link or handle</th><th scope="col">Saved by</th><th scope="col">Decision</th></tr></thead>
      <tbody>
        {#each data.pending as removal (removal.hash)}
          <tr>
            <td>{removal.requestedAt.replace('T', ' ')}</td>
            <td><code>{removal.target}</code></td>
            <td>{removal.kind === 'url' ? `${removal.savedBy} ${removal.savedBy === 1 ? 'workspace' : 'workspaces'}` : 'Handle'}</td>
            <td>
              <form method="POST" class="bar" {@attach submitting(on => (busy = on))}>
                <input type="hidden" name="hash" value={removal.hash} />
                <button class="primary" formaction="?/confirm" disabled={busy} aria-label="Confirm removal of {removal.target}">Confirm</button>
                <button formaction="?/reject" disabled={busy} aria-label="Reject removal of {removal.target}">Reject</button>
              </form>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</main>
