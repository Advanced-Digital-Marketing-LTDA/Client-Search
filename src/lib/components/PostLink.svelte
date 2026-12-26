<script lang="ts">
  import { resolve } from '$app/paths';
  import type { Guarded } from '#lib/server/communities.js';
  import type { ListedFind } from '#lib/server/finds.js';
  import { progressText } from '#lib/tasks.js';

  /** The button that opens a find's post or, while it is locked, the page with the posts to answer first; in stealth mode it says how many are done. */
  let { find, primary = false }: { find: Pick<Guarded<ListedFind>, 'url' | 'site' | 'title' | 'summary' | 'place'>; primary?: boolean } = $props();
</script>

{#if find.url !== null}
  <a class={['button', { primary }]} href={find.url} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open post on {find.site}: {find.title ?? find.summary}">Open post on {find.site}</a>
  {#if find.place}<span class="muted">{progressText(find.place)}</span>{/if}
{:else if find.place}
  <a class={['button', { primary }]} href={resolve('/app/communities/[id]', { id: find.place.id })}>Take part in {find.place.name} first</a>
  <span class="muted">Locked: {progressText(find.place)}</span>
{/if}

<style>
  .button, span { overflow-wrap: anywhere; }
</style>
