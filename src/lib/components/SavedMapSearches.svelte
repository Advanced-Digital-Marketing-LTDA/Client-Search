<script lang="ts">
  import type { Snippet } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { focused } from '#lib/focus.js';
  import { submitting } from '#lib/forms.js';
  import type { MapOutcome } from '#lib/map.js';
  import { count } from '#lib/text.js';

  interface Search {
    id: string;
    kind: string;
    place: string;
    words: string[] | null;
    area: string | null;
    taken: number;
    added: number;
    outcome: MapOutcome | null;
    running: boolean;
  }
  interface Props {
    searches: Search[];
    /** What the user is told of how a run ended. */
    outcomeText: Partial<Record<MapOutcome, string>>;
    /** The address of the businesses a search brought. */
    listOf: (search: string) => string;
    busy: boolean;
    none: Snippet;
  }

  /** A workspace's searches for businesses, with how far each got and the buttons that run and delete it. */
  let { searches, outcomeText, listOf, busy = $bindable(), none }: Props = $props();
  let deleting = $state('');
  /** The search whose deletion was called off last, whose button takes the focus back. */
  let kept = $state('');
  const running = $derived(searches.some(search => search.running));
  const added = (value: number) => `${count(value)} new ${value === 1 ? 'business' : 'businesses'}`;

  const REFRESH_MS = 5_000;
  // While a search runs, the page shows how far it got.
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => void invalidateAll(), REFRESH_MS);
    return () => clearInterval(timer);
  });
</script>

{#snippet act(action: 'run' | 'delete', label: string, { id, name }: { id: string; name: string })}
  <form method="POST" action="?/{action}" {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="search" value={id} />
    <button class={{ danger: action === 'delete' }} disabled={busy} aria-label="{label}: {name}">{label}</button>
  </form>
{/snippet}

{#each searches as search (search.id)}
  {const name = $derived(`${search.kind} in ${search.place}`)}
  <section class="card stack" aria-labelledby="search-{search.id}">
    <h2 id="search-{search.id}">{name}</h2>
    {#if search.words && search.words.length > 0}<p class="muted">Also: {search.words.join(', ')}</p>{/if}
    {#if search.running}
      <p>Searching{search.area ? ` ${search.area}` : ''}. {added(search.added)} so far.</p>
    {:else if search.outcome}
      <p>{outcomeText[search.outcome]}</p>
      <p class="muted">Last run: {added(search.added)}{search.area ? ` in ${search.area}` : ''}{search.taken > 0 ? `, for ${count(search.taken)} ${search.taken === 1 ? 'credit' : 'credits'}` : ''}.</p>
    {/if}
    <div class="actions">
      <a class="button" href={listOf(search.id)} aria-label="See businesses: {name}">See businesses</a>
      {#if !search.running}{@render act('run', search.outcome === 'more' ? 'Get more' : 'Search again', { id: search.id, name })}{/if}
      {#if deleting === search.id}
        <p tabindex="-1" {@attach focused}>Delete it? Its businesses stay.</p>
        {@render act('delete', 'Yes, delete', { id: search.id, name })}
        <button onclick={() => ([deleting, kept] = ['', search.id])} aria-label="Keep: {name}">Keep</button>
      {:else}
        <button class="danger" {@attach kept === search.id && focused} onclick={() => (deleting = search.id)} aria-label="Delete: {name}">Delete</button>
      {/if}
    </div>
  </section>
{:else}
  {@render none()}
{/each}

<style>
  .stack p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  h2, p, .button, button { overflow-wrap: anywhere; }
</style>
