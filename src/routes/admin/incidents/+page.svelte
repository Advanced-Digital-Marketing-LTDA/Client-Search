<script lang="ts">
  import IncidentForm from '#lib/components/IncidentForm.svelte';
  let { data, form } = $props();
  const decisions = { undecided: 'Not decided', report: 'Report', no_report: 'Not reported' } as const;
</script>

<svelte:head><title>Security incidents · ClientSearch</title></svelte:head>

<main class="stack">
  <h1>Security incidents</h1>
  <p>Record every incident that affects personal data, including the ones not reported. The ANPD notice is due within 3 business days of discovery, and the full report within 20 business days of the notice. The dates below skip weekends only, so check for holidays.</p>
  {#if data.incidents.length === 0}
    <p class="card" role="status">No incidents recorded.</p>
  {:else}
    <table>
      <thead><tr><th scope="col">Discovered</th><th scope="col">What happened</th><th scope="col">ANPD decision</th><th scope="col">Notice due</th><th scope="col">Full report due</th></tr></thead>
      <tbody>
        {#each data.incidents as incident (incident.id)}
          <tr>
            <td>{incident.discoveredAt.replace('T', ' ')}</td>
            <td><a href="/admin/incidents/{incident.id}">{incident.summary}</a></td>
            <td>{decisions[incident.decision]}{incident.reported ? ', notice sent' : ''}</td>
            <td>{incident.anpdNoticeBy}</td>
            <td>{incident.fullReportBy ?? 'After the notice'}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
  <h2>Record an incident</h2>
  <IncidentForm values={form?.values ?? {}} errors={form?.errors ?? {}} submit="Record incident" busyLabel="Recording…" />
</main>
