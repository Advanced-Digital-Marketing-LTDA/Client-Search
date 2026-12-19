<script lang="ts">
  import { page } from '$app/state';
  const notFound = $derived(page.status === 404);
  const title = $derived(notFound ? 'Page not found' : 'Something went wrong');
</script>

<svelte:head>
  <title>{title}</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main>
  <h1>{title}</h1>
  {#if page.error}
    {#if !notFound}<p>{page.error.message}</p>{/if}
    <p class="muted">Reference: <code>{page.error.requestId}</code></p>
  {/if}
  <p><a href="/">Return home</a></p>
</main>
