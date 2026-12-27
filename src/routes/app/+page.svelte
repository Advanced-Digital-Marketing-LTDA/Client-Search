<script lang="ts">
  import { resolve } from '$app/paths';
  import { navigating } from '$app/state';
  import FindFacts from '#lib/components/FindFacts.svelte';
  import PostLink from '#lib/components/PostLink.svelte';
  import { DONE, KIND_NAMES, listAddress, STATUS_NAMES } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';
  import { PLATFORMS } from '#lib/search/sites.js';
  import type { FindButton } from '#lib/server/find-actions.js';
  import type { FindQuery, ListedFind } from '#lib/server/finds.js';

  let { data, form } = $props();
  let busy = $state(false);
  const inbox = $derived(data.inbox);
  const LISTS = { inbox: 'Inbox', new: STATUS_NAMES.new, done: 'Done', won: STATUS_NAMES.won, lost: STATUS_NAMES.lost, saved: 'Saved', hidden: STATUS_NAMES.hidden };
  const EMPTY: Record<FindQuery['show'], string> = {
    inbox: 'No finds to work through. Your searches add new ones here as they run.',
    new: 'Nothing new. Finds you have not opened yet show here.',
    done: 'None done yet. Once you comment, bid or write to someone, open the find and mark it done.',
    won: 'None won yet. Open a find and set where it stands.',
    lost: 'None lost. Open a find to set where it stands.',
    saved: 'None saved yet. Save a find to keep it.',
    hidden: 'None hidden.'
  };

  /** The address of the list with some of what it asks for changed. */
  const listed = (changes: Partial<FindQuery>, button?: FindButton) => (inbox ? listAddress({ ...inbox.query, ...changes }, button) : '');
  const nameOf = (find: Pick<ListedFind, 'title' | 'summary'>) => find.title ?? find.summary;
</script>

{#snippet press(button: FindButton, label: string, find: Pick<ListedFind, 'id' | 'title' | 'summary'>)}
  <form method="POST" action={listed({}, button)} {@attach submitting(on => (busy = on))}>
    <input type="hidden" name="find" value={find.id} />
    <button disabled={busy} aria-label="{label} {nameOf(find)}">{label}</button>
  </form>
{/snippet}

<svelte:head><title>Your finds · ClientSearch</title></svelte:head>

<main>
  <header class="bar">
    <h1>Your finds</h1>
    <nav aria-label="Account">
      <a href="/app/searches">Searches</a>
      <a href="/app/map">Map search</a>
      <a href="/app/instagram">On Instagram</a>
      <a href="/app/openings">Job openings</a>
      <a href="/app/clients">Clients</a>
      <a href="/app/communities">Communities</a>
      <a href="/settings/business">Business profile</a>
      <a href="/settings/language">Search language</a>
      <a href="/settings/notifications">Notifications</a>
      <a href="/settings/security">Security settings</a>
      <a href="/settings/privacy">Privacy settings</a>
      <a href="/settings/keys">Provider keys</a>
      <a href="/settings/usage">Usage</a>
      {#if data.hosted}<a href="/settings/billing">Plan and credits</a>{/if}
      {#if data.admin}<a href="/admin/settings">Server settings</a>{/if}
      <a href="/install">Get the app</a>
      <form method="POST" action="/signout"><button>Sign out of {data.email}</button></form>
    </nav>
  </header>
  {#if inbox === null}
    <p class="card">Only the workspace’s owner can see and change its finds.</p>
  {:else}
    <h2>{inbox.workspace}</h2>
    {#if inbox.toDo === 'business'}
      <section class="card stack">
        <p>Start with what you do. Claude uses it to draft your search phrases and to score what they find.</p>
        <p><a class="button primary" href="/settings/business">Fill in your business profile</a></p>
      </section>
    {:else if inbox.toDo === 'search'}
      <section class="card stack">
        <p>Your business profile is saved. Next, tell ClientSearch who to look for.</p>
        <p><a class="button primary" href="/app/searches/new">Build your first search</a></p>
      </section>
    {/if}

    <nav aria-label="Lists of finds" class="lists">
      {#each Object.entries(LISTS) as [show, name] (show)}
        <a class="button" href={listed({ show: show as FindQuery['show'], page: 1 })} aria-current={inbox.query.show === show ? 'page' : undefined}>{name}</a>
      {/each}
    </nav>

    <form method="GET" action="/app" class="filters">
      {#if inbox.query.show !== 'inbox'}<input type="hidden" name="show" value={inbox.query.show} />{/if}
      <label>
        Kind
        <select name="kind" value={inbox.query.kind}>
          <option value="">Every kind</option>
          {#each Object.entries(KIND_NAMES) as [kind, name] (kind)}<option value={kind}>{name}</option>{/each}
        </select>
      </label>
      <label>
        Platform
        <select name="platform" value={inbox.query.platform}>
          <option value="">Every platform</option>
          {#each PLATFORMS as platform (platform.id)}<option value={platform.id}>{platform.name}</option>{/each}
        </select>
      </label>
      <label>
        Lowest score
        <select name="score" value={inbox.query.score}>
          <option value="">Each search’s own</option>
          <option value="0">Any score</option>
          {#each ['40', '50', '70', '80', '90'] as score (score)}<option value={score}>{score}</option>{/each}
        </select>
      </label>
      <label>
        Search
        <select name="search" value={inbox.query.search}>
          <option value="">Every search</option>
          {#if inbox.query.search !== '' && !inbox.searches.some(search => search.id === inbox.query.search)}<option value={inbox.query.search}>A search you no longer have</option>{/if}
          {#each inbox.searches as search (search.id)}<option value={search.id}>{search.name}</option>{/each}
        </select>
      </label>
      <label>
        Order
        <select name="order" value={inbox.query.order}>
          <option value="">{inbox.query.show === 'saved' ? 'Last saved first' : 'Newest first'}</option>
          <option value="score">Highest score first</option>
        </select>
      </label>
      {#if inbox.query.budget !== ''}<input type="hidden" name="budget" value={inbox.query.budget} />{/if}
      <button>Show finds</button>
    </form>

    {#if form?.errors}<p class="error" role="alert">{form.errors.form ?? form.errors.find}</p>{/if}
    {#if form?.did}<p class="success" role="status">{DONE[form.did]}</p>{/if}
    {#if navigating.to}<p class="muted" role="status">Loading…</p>{/if}

    {#if inbox.query.budget === 'low'}
      <p>These pay less than the smallest budget of their search. <a href={listed({ budget: '', page: 1 })}>Back to the others</a></p>
    {:else if inbox.lowBudget > 0}
      <p>{inbox.lowBudget.toLocaleString('en')} hidden for low budget. <a href={listed({ budget: 'low', page: 1 })}>Show {inbox.lowBudget === 1 ? 'it' : 'them'}</a></p>
    {/if}

    {#if inbox.finds.length > 0}
      <ol class="finds" aria-busy={navigating.to !== null}>
        {#each inbox.finds as find (find.id)}
          <li class="card">
            <!-- Opening a find marks it as opened, so its page is not loaded before it is asked for. -->
            <h2><a href={resolve('/app/finds/[id]', { id: find.id })} data-sveltekit-preload-data="off">{nameOf(find)}</a></h2>
            <FindFacts {find} now={inbox.now} />
            <div class="actions">
              <PostLink {find} />
              {#if !find.done && find.url !== null}<a class="button" href="{resolve('/app/finds/[id]', { id: find.id })}#done" data-sveltekit-preload-data="off" aria-label="Mark done {nameOf(find)}">Mark done</a>{/if}
              {#if find.saved}{@render press('unsave', 'Unsave', find)}{:else}{@render press('save', 'Save', find)}{/if}
              {#if find.status === 'hidden'}{@render press('unhide', 'Unhide', find)}{:else}{@render press('hide', 'Hide', find)}{/if}
            </div>
          </li>
        {/each}
      </ol>
    {:else}
      <div class="card empty" aria-busy={navigating.to !== null}>
        {#if inbox.lower > 0}
          <p>Nothing here scores high enough. <a href={listed({ score: '0' })}>Show {inbox.lower === 1 ? 'the 1 find' : `all ${inbox.lower.toLocaleString('en')} finds`} with a lower score</a></p>
        {:else if inbox.neither > 0}
          <p>Nothing here scores or pays enough. <a href={listed({ score: '0', budget: 'low' })}>Show {inbox.neither === 1 ? 'the 1 find' : `all ${inbox.neither.toLocaleString('en')} finds`} left out</a></p>
        {:else if inbox.query.page === 1 && inbox.lowBudget > 0}
          <p>Nothing here pays enough.</p>
        {:else if inbox.query.page > 1}
          <p>No more finds. <a href={listed({ page: 1 })}>Go to the first page</a></p>
        {:else if inbox.query.kind !== '' || inbox.query.platform !== '' || inbox.query.search !== '' || inbox.query.score !== '' || inbox.query.budget !== ''}
          <p>Nothing here matches. <a href={listed({ kind: '', platform: '', search: '', score: '', budget: '' })}>Show every find in this list</a></p>
        {:else}
          <p>{EMPTY[inbox.query.show]}</p>
        {/if}
      </div>
    {/if}
    {#if inbox.finds.length > 0 && (inbox.query.page > 1 || inbox.more)}
      <nav aria-label="Pages of finds" class="actions">
        {#if inbox.query.page > 1}<a class="button" href={listed({ page: inbox.query.page - 1 })}>{inbox.query.order === 'score' ? 'Higher scores' : 'Newer finds'}</a>{/if}
        {#if inbox.more}<a class="button" href={listed({ page: inbox.query.page + 1 })}>{inbox.query.order === 'score' ? 'Lower scores' : 'Older finds'}</a>{/if}
      </nav>
    {/if}
    <p class="muted">A find stays while it is saved or marked done. Any other is deleted 90 days after ClientSearch first found it.</p>
  {/if}
</main>

<style>
  .bar { margin-bottom: 1rem; }
  section.stack p { margin: 0; }
  .lists, .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .lists { margin: 1rem 0; }
  .lists a[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: .85rem; align-items: end; margin-bottom: 1rem; }
  .finds { display: grid; gap: 1rem; margin: 0 0 1rem; padding: 0; list-style: none; }
  .finds li { display: grid; gap: .5rem; min-width: 0; }
  .empty { margin-bottom: 1rem; }
  .empty p { margin: 0; }
  .finds h2 { margin: 0; font-size: 1.1rem; overflow-wrap: anywhere; }
</style>
