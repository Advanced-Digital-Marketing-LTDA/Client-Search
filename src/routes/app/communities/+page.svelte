<script lang="ts">
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { ago } from '#lib/finds.js';
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state(false);
  let broken = $state<App.Error | null>(null);
  /** The listed community whose ratio the last save was refused for. */
  const refused = $derived(form?.errors?.ratio ? data.communities.find(({ id }) => id === form.values?.community)?.id : undefined);
  /** What was wrong with the last save, unless it shows at its community. */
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
    <p>With stealth mode on, a find from one of these communities stays locked, without the link to its post or a reply idea, until you have done that community’s number of ordinary interactions since your last sales reply there. You do them by hand, from your own account. When a client’s daily sales tasks are locked, ClientSearch looks for posts to answer in each community where you have looked before, with one search a day at most, which takes credits when your other searches do.</p>
    <form method="POST" action={data.stealth ? '?/off' : '?/on'} {@attach submitting(on => (busy = on), error => (broken = error))}>
      <button class={data.stealth ? undefined : 'primary'} disabled={busy}>Turn stealth mode {data.stealth ? 'off' : 'on'}</button>
    </form>
    {#if form?.stealth !== undefined && !broken}<p class="success" role="status">Stealth mode is now {form.stealth ? 'on' : 'off'}.</p>{/if}
  </section>
  {#each data.communities as community (community.id)}
    <section class="card stack" aria-labelledby="community-{community.id}">
      <h2 id="community-{community.id}">{community.name}</h2>
      <p>{community.ordinary.toLocaleString('en')} of {community.ratio} ordinary interactions done{community.lastReplyAt ? ' since your last sales reply' : ''}.</p>
      <p>{community.lastReplyAt ? `${repliesText(community.replies)}, the last ${ago(community.lastReplyAt, data.now)}.` : 'No sales reply marked done yet.'}</p>
      <p class="actions">
        <a class="button primary" href="/app/communities/{community.id}">Find posts to answer in {community.name}</a>
        <a class="button" href={community.url} target="_blank" rel="noopener noreferrer nofollow">Open {community.name}</a>
        {#if community.rulesUrl}<a class="button" href={community.rulesUrl} target="_blank" rel="noopener noreferrer nofollow">Read the rules of {community.name}</a>{/if}
      </p>
      <form method="POST" action="?/ratio" class="actions" {@attach submitting(on => (busy = on), error => (broken = error))}>
        <input type="hidden" name="community" value={community.id} />
        <label>
          Ordinary interactions before each sales reply in {community.name}, 1 to {data.mostOrdinary}
          <input name="ratio" type="number" inputmode="numeric" min="1" max={data.mostOrdinary} step="1" required value={refused === community.id ? form?.values?.ratio : community.ratio} aria-invalid={refused === community.id ? 'true' : undefined} aria-describedby={refused === community.id ? 'ratio-error' : undefined} />
        </label>
        <button disabled={busy} aria-label="Save the number for {community.name}">Save</button>
      </form>
      {#if refused === community.id}<p class="error" id="ratio-error" role="alert">{form?.errors?.ratio}</p>{/if}
      {#if form?.changed === community.id && !broken}<p class="success" role="status">Saved: {community.ratio} before each sales reply in {community.name}.</p>{/if}
    </section>
  {:else}
    <p>No communities yet. Each subreddit, group or social site one of your finds comes from shows here. <a href="/app/searches">See your searches</a></p>
  {/each}
</main>

<style>
  h2, .button { overflow-wrap: anywhere; }
  section p { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
</style>
