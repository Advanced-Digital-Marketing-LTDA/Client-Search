<script lang="ts">
  import { resolve } from '$app/paths';
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import ReportedActions from '#lib/components/ReportedActions.svelte';
  import { submitting } from '#lib/forms.js';
  import { monthText } from '#lib/text.js';
  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  const report = $derived(data.report);
  const path = $derived({ id: data.clientId, month: report.month });
</script>

<svelte:head><title>{report.client}, {monthText(report.month)} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href={resolve('/app/clients/[id]', { id: data.clientId })}>Back to {report.client}</a></p>
  <h1>{report.client}, {monthText(report.month)}</h1>
  <p class="muted">{report.final ? 'Final. Nothing in it changes any more.' : 'So far. It becomes final once the month is over, and you can share it then.'}</p>
  <p class="actions">
    <a class="button" href={resolve('/app/clients/[id]/reports/[month]/pdf', path)} download>Download as PDF</a>
    <a class="button" href={resolve('/app/clients/[id]/reports/[month]/csv', path)} download>Download as CSV</a>
  </p>
  {#if form?.errors}<p class="error" role="alert">{form.errors.form}</p>{/if}
  <BrokenForm error={broken} />
  {#if form?.shared !== undefined && !broken}<p class="success" role="status">{form.shared ? 'The link is on. Copy it and send it to your client.' : 'The link is off and will not work again.'}</p>{/if}
  {#if report.final}
    <section class="card stack" aria-labelledby="share">
      <h2 id="share">Share with your client</h2>
      {#if data.link}
        <label>Link to this report <input readonly value={data.link} onfocus={event => event.currentTarget.select()} /></label>
        <p class="muted">Anyone with the link can read this report, and nothing else from your account.</p>
      {:else}
        <p class="muted">Make a link that shows this report to anyone who has it, and nothing else from your account.</p>
      {/if}
      <form method="POST" action={data.link ? '?/unshare' : '?/share'} {@attach submitting(on => (busy = on), error => (broken = error))}>
        <button class={data.link ? 'danger' : 'primary'} disabled={busy}>{data.link ? 'Turn the link off' : 'Make a link'}</button>
      </form>
    </section>
  {/if}
  <ReportedActions actions={report.actions} />
</main>

<style>
  h1 { overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  section p { margin: 0; }
</style>
