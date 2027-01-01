<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { ago } from '#lib/finds.js';
  import { LOCKED_FROM } from '#lib/search/communities.js';
  import { submitting } from '#lib/forms.js';
  import { whereText } from '#lib/tasks.js';
  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  /** The listed platform whose ratio the last save was refused for. */
  const refused = $derived(form?.errors?.ratio ? data.platforms.find(({ key }) => key === form.values?.platform)?.key : undefined);
  /** What was wrong with the last save, unless it shows at its platform. */
  const problems = $derived(form?.errors && !refused ? Object.values(form.errors).join(' ') : '');
  const repliesText = (replies: number) => `${replies.toLocaleString('en')} sales ${replies === 1 ? 'reply' : 'replies'}`;
</script>

<svelte:head><title>Your communities · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Your communities</h1>
  <p>The subreddits, groups and social sites your finds come from. People there welcome those who take part, so read each one’s rules and join its ordinary talk before you reply to sell.</p>
  {#if problems}<p class="error" role="alert">{problems}</p>{/if}
  <BrokenForm error={broken} />
  <section class="card stack" aria-labelledby="stealth-title">
    <h2 id="stealth-title">Stealth mode is {data.stealth ? 'on' : 'off'}</h2>
    <p>With stealth mode on, a find from one of these communities that scores {LOCKED_FROM} or more stays locked, without the link to its post or a reply idea, until you have done its number of ordinary interactions since your last sales reply to such a find there. A find that scores under {LOCKED_FROM} stays open, and replying to it does not restart the count. Each subreddit has a count of its own. On any other platform, what you do anywhere counts for all of it. You do them by hand, from your own account. When a client’s daily sales tasks are locked, ClientSearch looks for posts to answer in each community where you have looked before, once a day at most, which takes credits when your searches do.</p>
    <form method="POST" action={data.stealth ? '?/off' : '?/on'} {@attach submitting(on => (busy = on), error => (broken = error))}>
      <button class={data.stealth ? undefined : 'primary'} disabled={busy}>Turn stealth mode {data.stealth ? 'off' : 'on'}</button>
    </form>
    {#if form?.stealth !== undefined && !broken}<p class="success" role="status">Stealth mode is now {form.stealth ? 'on' : 'off'}.</p>{/if}
  </section>
  {#each data.platforms as platform (platform.key)}
    <section class="card stack" aria-labelledby="platform-{platform.key}">
      <h2 id="platform-{platform.key}">{platform.name}</h2>
      <p>{platform.ordinary.toLocaleString('en')} of {platform.ratio} ordinary interactions done. A sales reply to a find that scores {LOCKED_FROM} or more starts this count again.</p>
      <p>{platform.lastReplyAt ? `${repliesText(platform.replies)}, the last ${ago(platform.lastReplyAt, data.now)}.` : 'No sales reply marked done yet.'}</p>
      <form method="POST" action="?/ratio" class="actions" {@attach submitting(on => (busy = on), error => (broken = error))}>
        <input type="hidden" name="platform" value={platform.key} />
        <label>
          Ordinary interactions before each sales reply {whereText(platform)}, 1 to {data.mostOrdinary}
          <input name="ratio" type="number" inputmode="numeric" min="1" max={data.mostOrdinary} step="1" required value={refused === platform.key ? form?.values?.ratio : platform.ratio} aria-invalid={refused === platform.key ? 'true' : undefined} aria-describedby={refused === platform.key ? 'ratio-error' : undefined} />
        </label>
        <button disabled={busy} aria-label="Save the number for {platform.name}">Save</button>
      </form>
      {#if refused === platform.key}<p class="error" id="ratio-error" role="alert">{form?.errors?.ratio}</p>{/if}
      {#if form?.changed === platform.key && !broken}<p class="success" role="status">Saved: {platform.ratio} before each sales reply {whereText(platform)}.</p>{/if}
      <ul class="stack">
        {#each platform.communities as community (community.id)}
          <li class="stack">
            {#if community.name !== platform.name}<h3>{community.name}</h3>{/if}
            <p class="actions">
              <a class="button primary" href="/app/communities/{community.id}">Find posts to answer in {community.name}</a>
              <a class="button" href={community.url} target="_blank" rel="noopener noreferrer nofollow">Open {community.name}</a>
              {#if community.rulesUrl}<a class="button" href={community.rulesUrl} target="_blank" rel="noopener noreferrer nofollow">Read the rules of {community.name}</a>{/if}
            </p>
          </li>
        {/each}
      </ul>
    </section>
  {:else}
    <p>No communities yet. Each subreddit, group or social site one of your finds comes from shows here. <a href="/app/searches">See your searches</a></p>
  {/each}
</main>

<style>
  h2, h3, .button { overflow-wrap: anywhere; }
  section p, h3 { margin: 0; }
  h3 { font-size: 1.05rem; }
  ul { margin: 0; padding: 0; list-style: none; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
</style>
