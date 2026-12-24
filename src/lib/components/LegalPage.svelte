<script lang="ts">
  import type { Snippet } from 'svelte';
  let { title, lang, version, versionLabel, other, children }: { title: string; lang: string; version: string; versionLabel: string; other: { href: string; label: string; lang: string }; children: Snippet } = $props();
</script>

<svelte:head><title>{title} · ClientSearch</title></svelte:head>

<main class="legal" {lang}>
  <p class="bar"><a href="/">ClientSearch</a> <a href={other.href} lang={other.lang} hreflang={other.lang}>{other.label}</a></p>
  <h1>{title}</h1>
  <p class="muted">{versionLabel} {version}</p>
  {@render children()}
</main>

<style>
  .legal { max-width: 46rem; }
  .legal :global(a) { overflow-wrap: anywhere; }
  .legal :global(h2) { margin-top: 2rem; font-size: 1.2rem; }
  .legal :global(table) { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: .95rem; }
  .legal :global(th), .legal :global(td) { text-align: left; vertical-align: top; padding: .5rem; border-bottom: 1px solid var(--line); }
  .legal :global(.table) { overflow-x: auto; }
</style>
