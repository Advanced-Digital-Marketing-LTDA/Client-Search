<script lang="ts">
  import { LEAD_STATUS_NAMES, type LeadStatus } from '#lib/map.js';

  /** The lists of a workspace's businesses, or of `what` else it has, by where it stands with them, each at the address `listAt` gives. */
  let { status, listAt, what = 'businesses' }: { status: LeadStatus; listAt: (status: LeadStatus) => string; what?: string } = $props();
</script>

<nav aria-label="Lists of {what}">
  {#each Object.entries(LEAD_STATUS_NAMES) as [id, name] (id)}
    <a class="button" href={listAt(id as LeadStatus)} aria-current={status === id ? 'page' : undefined}>{name}</a>
  {/each}
</nav>

<style>
  nav { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: 1rem 0; }
  a[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
</style>
