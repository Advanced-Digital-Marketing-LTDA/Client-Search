<script lang="ts">
  import IncidentForm from '#lib/components/IncidentForm.svelte';
  let { data, form } = $props();
</script>

<svelte:head><title>Security incident · ClientSearch</title></svelte:head>

<main class="stack">
  <p><a href="/admin/incidents">All incidents</a></p>
  <h1>Security incident</h1>
  <p>Recorded {data.recordedAt.replace('T', ' ')} Brasília time. ANPD notice due by {data.anpdNoticeBy}; full report due {data.fullReportBy === null ? '20 business days after the notice is sent' : `by ${data.fullReportBy}`}, weekends skipped.</p>
  {#if form?.saved}<p class="card success" role="status">Saved.</p>{/if}
  <IncidentForm values={form?.values ?? data.values} errors={form?.errors ?? {}} submit="Save incident" busyLabel="Saving…" />
</main>
