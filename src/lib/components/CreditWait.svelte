<script lang="ts">
  import { WAITING } from '#lib/credits.js';
  /** Says that some or all of a workspace's searches wait for credits. */
  let { wait }: { wait: 'none' | keyof typeof WAITING } = $props();
</script>

{#if wait !== 'none'}<p class="card">{WAITING[wait]} <a href="/settings/billing">See your plan and credits</a></p>{/if}
