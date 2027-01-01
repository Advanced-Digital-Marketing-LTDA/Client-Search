<script lang="ts">
  import { untrack } from 'svelte';
  import { addressOf } from '#lib/address.js';
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { ACTION_NAMES, ago, ORDINARY_TYPES } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';
  import { LOCKED_FROM } from '#lib/search/communities.js';
  import { progressText, whereText } from '#lib/tasks.js';

  let { data, form } = $props();
  let busy = $state(false);
  let looking = $state(false);
  let broken = $state<App.Error | null>(null);
  const community = $derived(data.community);
  const id = $derived(data.community.id);
  /** What is typed stays while the page of this community is open, also when a button of a post is pressed. */
  let keyword = $derived.by(() => {
    void id;
    return untrack(() => form?.values?.keyword ?? form?.keyword ?? '');
  });
  /** The post whose form was refused. */
  const refused = $derived(form?.errors && !form.errors.form ? form.values?.post : undefined);
  const DID = $derived({ done: `Marked done. It counts towards your next sales reply ${whereText(community.platform)}.`, undo: 'Not done any more.', dismiss: 'Taken off your list.' });
  const about = $derived(form?.keyword ? ` about “${form.keyword}”` : '');
  const none = $derived(`No new posts${about} to answer this time. ${about ? 'Try another keyword, or leave it empty for random posts.' : 'Try once more, or again in a few days.'}`);
  const added = $derived(form?.added === undefined ? undefined : form.added === 0 ? none : `${form.added} new ${form.added === 1 ? 'post' : 'posts'}${about} to answer.`);
  const said = $derived(broken ? undefined : form?.did ? DID[form.did] : added);
  const nameOf = (post: { title: string | null; summary: string }) => post.title ?? post.summary;
  const submitted = submitting(on => (busy = on), error => (broken = error));
</script>

<svelte:head><title>{community.name} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/communities">Back to your communities</a></p>
  <h1>Take part in {community.name}</h1>
  <p>{progressText(community)}.{community.ordinary >= community.ratio ? ' You can reply to sell there now.' : ''}{#if community.ordinary >= community.ratio}&nbsp;<a href="/app">Go to your finds</a>{/if}</p>
  <p class="muted">A sales reply to a find that scores {LOCKED_FROM} or more starts this count again.</p>
  {#if community.rulesUrl}<p><a href={community.rulesUrl} target="_blank" rel="noopener noreferrer nofollow">Read the rules of {community.name}</a></p>{/if}

  <section class="card stack" aria-labelledby="look-title">
    <h2 id="look-title">Get posts to answer</h2>
    <p class="muted">ClientSearch gives you up to {data.most} posts of the last 7 days here to choose from: random ones, or ones about your keyword. Claude leaves out ads, jobs and people who want to hire.{data.credits > 0 ? ` Each time takes ${data.credits} credit${data.credits === 1 ? '' : 's'}.` : ''}{data.stealth ? ` Once you have done this here, ClientSearch also gets random posts by itself on a day with a sales task here when you have too few posts to answer ${whereText(community.platform)}, once a day at most.` : ''}</p>
    <form method="POST" action="?/refresh" class="stack" {@attach submitting(on => (busy = looking = on), error => (broken = error))}>
      <label>
        Keyword (optional)
        <input name="keyword" maxlength="100" placeholder="Leave empty for random posts" bind:value={keyword} aria-invalid={form?.errors?.keyword ? 'true' : undefined} aria-describedby={form?.errors?.keyword ? 'keyword-error' : undefined} />
      </label>
      {#if form?.errors?.keyword}<p class="error" id="keyword-error" role="alert">{form.errors.keyword}</p>{/if}
      <button class="primary" disabled={busy}>{looking ? 'Getting posts…' : 'Get posts'}</button>
    </form>
    {#if community.refreshedAt}<p class="muted">Last looked {ago(community.refreshedAt, data.now)}.</p>{/if}
  </section>

  {#if form?.errors?.form ?? form?.errors?.post}<p class="error" role="alert">{form?.errors?.form ?? form?.errors?.post}</p>{/if}
  <BrokenForm error={broken} />
  {#if said}<p class="success" role="status">{said}</p>{/if}

  <h2>To answer{data.waiting > 0 ? ` (${data.waiting.toLocaleString('en')})` : ''}</h2>
  {#each data.toAnswer as post (post.id)}
    <article class="card stack" aria-labelledby="post-{post.id}">
      <h3 id="post-{post.id}">{nameOf(post)}</h3>
      {#if post.title !== null}<p>{post.summary}</p>{/if}
      <p class="muted">{post.publishedAt ? `Posted ${ago(post.publishedAt, data.now)}` : `Found ${ago(post.foundAt, data.now)}`}</p>
      <div class="actions">
        <a class="button primary" href={post.url} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open post {nameOf(post)}">Open post</a>
        <form method="POST" action="?/dismiss" {@attach submitted}>
          <input type="hidden" name="post" value={post.id} />
          <button disabled={busy} aria-label="Not for me: {nameOf(post)}">Not for me</button>
        </form>
      </div>
      <form method="POST" action="?/done" class="actions" {@attach submitted}>
        <input type="hidden" name="post" value={post.id} />
        <label>
          What you did
          <select name="type" value={refused === post.id ? form?.values?.type : 'comment'} aria-invalid={refused === post.id && form?.errors?.type ? 'true' : undefined} aria-describedby={refused === post.id && form?.errors?.type ? 'type-error' : undefined}>
            {#each ORDINARY_TYPES as type (type)}<option value={type}>{ACTION_NAMES[type]}</option>{/each}
          </select>
        </label>
        {#if data.clients.length > 0}
          <label>
            Client
            <select name="client" value={(refused === post.id ? form?.values?.client : undefined) ?? data.forClient ?? ''} aria-invalid={refused === post.id && form?.errors?.client ? 'true' : undefined} aria-describedby={refused === post.id && form?.errors?.client ? 'client-error' : undefined}>
              <option value="">No client</option>
              {#each data.clients as client (client.id)}<option value={client.id}>{client.name}</option>{/each}
            </select>
          </label>
        {/if}
        <label>
          Link to yours (optional)
          <input name="link" type="url" maxlength="2000" value={refused === post.id ? form?.values?.link : ''} aria-invalid={refused === post.id && form?.errors?.link ? 'true' : undefined} aria-describedby={refused === post.id && form?.errors?.link ? 'link-error' : undefined} />
        </label>
        <button disabled={busy} aria-label="Mark done: {nameOf(post)}">Mark done</button>
      </form>
      {#if refused === post.id}
        {#if form?.errors?.type}<p class="error" id="type-error" role="alert">{form.errors.type}</p>{/if}
        {#if form?.errors?.client}<p class="error" id="client-error" role="alert">{form.errors.client}</p>{/if}
        {#if form?.errors?.link}<p class="error" id="link-error" role="alert">{form.errors.link}</p>{/if}
      {/if}
    </article>
  {:else}
    <p>{community.refreshedAt ? 'Nothing left to answer. Get more posts above.' : 'No posts yet. Get some above.'}</p>
  {/each}

  {#if data.elsewhere.length > 0}
    <h2>More to answer on {community.platform.name}</h2>
    <p>These count towards your next sales reply just as well.</p>
    <ul class="stack">
      {#each data.elsewhere as { id, name, waiting } (id)}<li><a href={addressOf(['app', 'communities', id], data.from ? { client: data.from } : {})}>{waiting.toLocaleString('en')} in {name}</a></li>{/each}
    </ul>
  {/if}

  {#if data.answered.length > 0}
    <h2>Done here</h2>
    <ul class="stack">
      {#each data.answered as post (post.id)}
        <li class="actions">
          <span>{ACTION_NAMES[post.type]} on {#if post.url !== null}<a href={post.url} target="_blank" rel="noopener noreferrer nofollow">{nameOf(post)}</a>{:else}{nameOf(post)} (a locked find){/if}{post.client ? ` for ${post.client}` : ''}, {ago(post.doneAt, data.now)}{#if post.ownUrl}&nbsp;· <a href={post.ownUrl} target="_blank" rel="noopener noreferrer nofollow" aria-label="Open yours on {nameOf(post)}">Open yours</a>{/if}</span>
          {#if post.final}
            <span class="muted">In a final report</span>
          {:else}
            <form method="POST" action="?/undo" {@attach submitted}>
              <input type="hidden" name="post" value={post.id} />
              <button disabled={busy} aria-label="Undo {nameOf(post)}">Undo</button>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</main>

<style>
  h1, h3, span, .button { overflow-wrap: anywhere; }
  h3 { font-size: 1.05rem; margin: 0; }
  .card p { margin: 0; }
  ul { padding: 0; list-style: none; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
</style>
