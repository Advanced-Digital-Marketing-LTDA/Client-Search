<script lang="ts">
  import { ACTION_NAMES } from '#lib/finds.js';
  import { actionFacts, platformText, sectionsOf } from '#lib/reports.js';
  import type { Report } from '#lib/server/reports.js';

  /** What was done for a client in a month, to sell and otherwise, each with its links. */
  let { report }: { report: Pick<Report, 'actions' | 'platforms'> } = $props();
</script>

{#if report.platforms.length > 0}
  <h2>Subreddits and platforms</h2>
  <ul>
    {#each report.platforms as platform (platform.key)}<li>{platformText(platform)}</li>{/each}
  </ul>
{/if}
{#each sectionsOf(report.actions) as { title, actions } (title)}
  <h2>{title}</h2>
  <ol>
    {#each actions as action (action.id)}
      <li class="card">
        <h3><a href={action.url} target="_blank" rel="noopener noreferrer nofollow">{action.title}</a></h3>
        <p class="muted">{actionFacts(action)}</p>
        {#if action.ownUrl}<p><a href={action.ownUrl} target="_blank" rel="noopener noreferrer nofollow" aria-label="See the {ACTION_NAMES[action.type].toLowerCase()} on {action.title}">See the {ACTION_NAMES[action.type].toLowerCase()}</a></p>{/if}
      </li>
    {/each}
  </ol>
{/each}

<style>
  ul { overflow-wrap: anywhere; }
  ol { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  ol li { display: grid; gap: .5rem; min-width: 0; overflow-wrap: anywhere; }
  h3 { margin: 0; font-size: 1.1rem; }
  p { margin: 0; }
</style>
