<script lang="ts">
  import { ago, GOOD_BUDGET, KIND_NAMES, NO_BUDGET, STATUS_NAMES } from '#lib/finds.js';
  import { platformName } from '#lib/search/sites.js';
  import type { ListedFind } from '#lib/server/finds.js';

  /** What is known of a find: its score, kind, platform, age, place and budget, its summary unless that stands in for its title, and where it stands. */
  let { find, now }: { find: Omit<ListedFind, 'url'>; now: Date } = $props();
  const age = $derived(find.publishedAt ? `posted ${ago(find.publishedAt, now)}` : `found ${ago(find.foundAt, now)}`);
</script>

<p class="muted"><strong>Score {find.score}</strong> · {[KIND_NAMES[find.kind], platformName(find.site), age, find.location, find.budget ?? NO_BUDGET, find.goodBudget && GOOD_BUDGET].filter(Boolean).join(' · ')}</p>
{#if find.title !== null}<p>{find.summary}</p>{/if}
<p class="muted">{STATUS_NAMES[find.status]}{find.done ? ' · Done' : ''}{find.saved ? ' · Saved' : ''}{find.search ? ` · From ${find.search}` : ''}</p>

<style>
  p { margin: 0; overflow-wrap: anywhere; }
  strong { color: var(--text); }
</style>
