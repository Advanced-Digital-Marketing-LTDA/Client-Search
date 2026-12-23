<script lang="ts">
  import type { Snippet } from 'svelte';
  // A table that scrolls inside its card when the screen is narrower than it is.
  let { children }: { children: Snippet } = $props();
</script>

<div class="scroll"><table>{@render children()}</table></div>

<style>
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  table :global(:is(th, td)) { padding: .4rem .5rem .4rem 0; text-align: left; border-bottom: 1px solid var(--line); }
  table :global(tbody th) { font-weight: 400; }
  table :global(td) { font-variant-numeric: tabular-nums; }
</style>
