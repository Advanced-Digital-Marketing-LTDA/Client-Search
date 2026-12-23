<script lang="ts">
  import SearchBuilder from '#lib/components/SearchBuilder.svelte';
  let { data, form } = $props();
</script>

<svelte:head><title>New search · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/searches">Back to your searches</a></p>
  <h1>New search</h1>
  <SearchBuilder builder={data.builder} {form} saveLabel="Save search" />
</main>
