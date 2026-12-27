<script lang="ts">
  import { page } from '$app/state';

  /** The lists map search has, each for a kind of lead. */
  const FEEDS = { '/app/map': 'No website', '/app/map/websites': 'Bad website', '/app/map/new': 'New listings' };
</script>

<nav aria-label="Map search lists">
  {#each Object.entries(FEEDS) as [href, name] (href)}<a class="button" {href} aria-current={page.url.pathname === href ? 'page' : undefined}>{name}</a>{/each}
</nav>

<style>
  nav { display: flex; flex-wrap: wrap; gap: .5rem; margin: 1rem 0; }
  a[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
</style>
