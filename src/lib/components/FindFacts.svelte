<script lang="ts">
  import { ago, KIND_NAMES } from '#lib/finds.js';
  import type { ListedFind } from '#lib/server/finds.js';

  /** The facts of a find on one line: its score, kind, site, age, place and budget. */
  let { find, now }: { find: ListedFind; now: Date } = $props();
  const age = $derived(find.publishedAt ? `posted ${ago(find.publishedAt, now)}` : `found ${ago(find.foundAt, now)}`);
</script>

<p class="muted"><strong>Score {find.score}</strong> · {[KIND_NAMES[find.kind], find.site, age, find.location, find.budget].filter(Boolean).join(' · ')}</p>

<style>
  p { margin: 0; overflow-wrap: anywhere; }
  strong { color: var(--text); }
</style>
