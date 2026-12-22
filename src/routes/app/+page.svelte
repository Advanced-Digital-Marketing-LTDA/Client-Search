<script lang="ts">
  let { data } = $props();
</script>

<svelte:head><title>Your finds · ClientSearch</title></svelte:head>

<main>
  <header class="bar">
    <h1>Your finds</h1>
    <nav aria-label="Account">
      <a href="/app/searches">Searches</a>
      <a href="/settings/business">Business profile</a>
      <a href="/settings/security">Security settings</a>
      <a href="/settings/privacy">Privacy settings</a>
      <a href="/settings/keys">Provider keys</a>
      <form method="POST" action="/signout"><button>Sign out of {data.email}</button></form>
    </nav>
  </header>
  {#each data.workspaces as workspace (workspace.id)}
    <section class="card stack">
      <h2>{workspace.name}</h2>
      {#if workspace.toDo === 'business'}
        <p>Start with what you do. Claude uses it to draft your search phrases and to score what they find.</p>
        <p><a class="button primary" href="/settings/business">Fill in your business profile</a></p>
      {:else if workspace.toDo === 'search'}
        <p>Your business profile is saved. Next, tell ClientSearch who to look for.</p>
        <p><a class="button primary" href="/app/searches/new">Build your first search</a></p>
      {/if}
      <p class="muted">The list of finds is not ready yet. <a href="/app/searches">Your searches</a> collect them meanwhile.</p>
    </section>
  {:else}
    <p class="error" role="alert">Your account has no workspace. Contact support with the reference on this page.</p>
  {/each}
</main>
