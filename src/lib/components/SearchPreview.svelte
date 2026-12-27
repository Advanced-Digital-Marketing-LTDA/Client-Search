<script lang="ts">
  import RelevantChoice from '#lib/components/RelevantChoice.svelte';
  import { GOOD_BUDGET, NO_BUDGET } from '#lib/finds.js';
  import { hasUnscored } from '#lib/search/estimate.js';
  import { markOf, withMark } from '#lib/search/marks.js';
  import type { RatedExample } from '#lib/server/ai/score.js';
  import type { Preview, PreviewFind } from '#lib/server/preview.js';

  let { preview, marks = $bindable(), mostMarks }: { preview: Preview; marks: RatedExample[]; mostMarks: number } = $props();

  const day = (time: Date) => time.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
  const facts = (find: PreviewFind) => [find.site, find.publishedAt && day(find.publishedAt), find.location, find.budget ?? NO_BUDGET, find.low && 'Under your smallest budget', find.good && GOOD_BUDGET].filter(Boolean).join(' · ');
</script>

{#if preview.finds.length === 0}
  <p role="status">This search found nothing in its look-back. Try other phrases, more platforms or a longer look-back.</p>
{:else}
  <div role="status">
    <p>Found {preview.found} {preview.found === 1 ? 'post' : 'posts'}. {preview.found > preview.finds.length ? `Here are ${preview.finds.length} of the newest, spread over the platforms.` : ''}</p>
    {#if hasUnscored(preview.groups)}<p>Claude could not score any post from at least one platform, so there is no estimate of finds a month.</p>{/if}
  </div>
  <ol class="finds">
    {#each preview.finds as find, at (find.url)}
      <li>
        <a href={find.url} target="_blank" rel="noopener noreferrer nofollow">{find.title ?? find.summary}</a>
        <p class="muted">Score {find.intent} · {facts(find)}</p>
        {#if find.title !== null}<p>{find.summary}</p>{/if}
        <RelevantChoice label="Rate find {at + 1}" about="find {at + 1}" relevant={markOf(marks, find)} button={relevant => ({ type: 'button', onclick: () => (marks = withMark(marks, find, relevant, mostMarks)) })} />
      </li>
    {/each}
  </ol>
{/if}

<style>
  .finds { display: grid; gap: 1rem; margin: 0; padding: 0; list-style: none; }
  li { display: grid; gap: .5rem; border-top: 1px solid var(--line); padding-top: 1rem; }
  li p { margin: 0; }
  a { overflow-wrap: anywhere; }
</style>
