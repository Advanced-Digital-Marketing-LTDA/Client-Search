<script lang="ts">
  import ReportedActions from '#lib/components/ReportedActions.svelte';
  import { monthText } from '#lib/text.js';
  let { data } = $props();
  const title = $derived(`${data.report.client}, ${monthText(data.report.month)}`);
</script>

<svelte:head>
  <title>{title} · ClientSearch</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<main class="medium">
  <h1>{title}</h1>
  <ReportedActions actions={data.report.actions} />
</main>

<style>
  h1 { overflow-wrap: anywhere; }
</style>
