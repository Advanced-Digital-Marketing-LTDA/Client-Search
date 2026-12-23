<script lang="ts">
  import { ACTION_NAMES } from '#lib/finds.js';
  import { actionFacts, actionsText } from '#lib/reports.js';
  import type { ReportedAction } from '#lib/server/reports.js';

  /** What was done for a client in a month, each with its links. */
  let { actions }: { actions: ReportedAction[] } = $props();
</script>

<h2>{actionsText(actions.length)}</h2>
<ol>
  {#each actions as action (action.id)}
    <li class="card">
      <h3><a href={action.url} target="_blank" rel="noopener noreferrer nofollow">{action.title}</a></h3>
      <p class="muted">{actionFacts(action)}</p>
      {#if action.ownUrl}<p><a href={action.ownUrl} target="_blank" rel="noopener noreferrer nofollow" aria-label="See the {ACTION_NAMES[action.type].toLowerCase()} on {action.title}">See the {ACTION_NAMES[action.type].toLowerCase()}</a></p>{/if}
    </li>
  {/each}
</ol>

<style>
  ol { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  li { display: grid; gap: .5rem; min-width: 0; overflow-wrap: anywhere; }
  h3 { margin: 0; font-size: 1.1rem; }
  p { margin: 0; }
</style>
