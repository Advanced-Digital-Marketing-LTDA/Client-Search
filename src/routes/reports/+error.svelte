<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head>
  <title>Report · ClientSearch</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<main class="medium">
  <h1>No report to show</h1>
  <p>{page.error?.message}</p>
  <p class="muted">Reference: <code>{page.error?.requestId}</code></p>
</main>
