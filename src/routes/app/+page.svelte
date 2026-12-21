<script lang="ts">
  let { data } = $props();
</script>

<svelte:head><title>Your finds · ClientSearch</title></svelte:head>

<main>
  <header class="bar">
    <h1>Your finds</h1>
    <nav aria-label="Account">
      <a href="/settings/security">Security settings</a>
      <a href="/settings/privacy">Privacy settings</a>
      <a href="/settings/keys">Provider keys</a>
      <form method="POST" action="/signout"><button>Sign out of {data.email}</button></form>
    </nav>
  </header>
  {#each data.workspaces as workspace (workspace.id)}
    <section class="card">
      <h2>{workspace.name}</h2>
      <p class="muted">No finds yet. Searches you create will show their finds here.</p>
    </section>
  {:else}
    <p class="error" role="alert">Your account has no workspace. Contact support with the reference on this page.</p>
  {/each}
</main>
