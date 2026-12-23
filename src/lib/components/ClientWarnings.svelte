<script lang="ts">
  import MissingKeys from '#lib/components/MissingKeys.svelte';
  import type { ClientStanding } from '#lib/server/client-actions.js';
  import { dayText } from '#lib/text.js';
  /** What keeps a client's tasks from being found or from reaching its user. */
  let { client, reachable }: { client: ClientStanding & { notify: boolean }; reachable: boolean } = $props();
</script>

{#if client.notify && !reachable}<p class="error">No phone, computer or Telegram chat takes your notifications yet. <a href="/settings/notifications">Turn one on</a></p>{/if}
{#each client.searches as search (search.id)}<MissingKeys names={search.keyless} search={search.name} />{/each}
{#if client.emailFailedAt}<p class="error">An email of its tasks may not have reached you on {dayText(client.emailFailedAt.toISOString().slice(0, 10))}.</p>{/if}
