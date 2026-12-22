<script lang="ts">
  import { markOf, withMark } from '#lib/search/marks.js';
  import type { RatedExample } from '#lib/server/ai/score.js';
  import type { Preview, PreviewFind } from '#lib/server/preview.js';

  let { preview, marks = $bindable(), mostMarks }: { preview: Preview; marks: RatedExample[]; mostMarks: number } = $props();

  const day = (time: Date) => time.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
  const facts = (find: PreviewFind) => [find.site, find.publishedAt && day(find.publishedAt), find.location, find.budget].filter(Boolean).join(' · ');
</script>

{#if preview.finds.length === 0}
  <p role="status">This search found nothing in its look-back. Try other phrases, more platforms or a longer look-back.</p>
{:else}
  <p role="status">Found {preview.found} {preview.found === 1 ? 'post' : 'posts'}. {preview.found > preview.finds.length ? `Here are ${preview.finds.length} of the newest.` : ''}</p>
  <ol class="finds">
    {#each preview.finds as find, at (find.url)}
      <li>
        <a href={find.url} target="_blank" rel="noopener noreferrer nofollow">{find.title ?? find.summary}</a>
        <p class="muted">Score {find.intent} · {facts(find)}</p>
        {#if find.title !== null}<p>{find.summary}</p>{/if}
        <div role="group" aria-label="Rate find {at + 1}" class="bar">
          <button type="button" aria-label="Relevant: find {at + 1}" aria-pressed={markOf(marks, find) === true} onclick={() => (marks = withMark(marks, find, true, mostMarks))}>Relevant</button>
          <button type="button" aria-label="Not relevant: find {at + 1}" aria-pressed={markOf(marks, find) === false} onclick={() => (marks = withMark(marks, find, false, mostMarks))}>Not relevant</button>
        </div>
      </li>
    {/each}
  </ol>
{/if}

<style>
  .finds { display: grid; gap: 1rem; margin: 0; padding: 0; list-style: none; }
  li { display: grid; gap: .5rem; border-top: 1px solid var(--line); padding-top: 1rem; }
  li p { margin: 0; }
  .bar { justify-content: flex-start; }
  a { overflow-wrap: anywhere; }
  button[aria-pressed='true'] { border-color: var(--accent); background: var(--accent); color: var(--accent-text); }
</style>
