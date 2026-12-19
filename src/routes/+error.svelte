<script lang="ts">
  import { page } from '$app/state';
  const title = $derived(page.status === 404 ? 'Page not found' : 'Something went wrong');
</script>

<svelte:head>
  <title>{title}</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main>
  <h1>{title}</h1>
  {#if page.status !== 404 && page.error?.requestId}
    <p class="muted">Reference: <code>{page.error.requestId}</code></p>
  {/if}
  <p><a href="/">Return home</a></p>
</main>
