<script lang="ts">
  import { applyAction, enhance, type SubmitFunction } from '$app/forms';
  import { fromAction } from 'svelte/attachments';
  import BrokenForm from '#lib/components/BrokenForm.svelte';

  interface Props {
    /** The reply idea the page was loaded with. */
    reply: string | null | undefined;
    /** Links to the user's past work, or null without a business profile. */
    pastWork: string[] | null;
    /** What writing one takes; none on the user's own keys. */
    credits: number;
  }
  let { reply, pastWork, credits }: Props = $props();

  // The answer is kept here, not in the page's form: Claude takes a while, so the user may have moved on, or be typing
  // their progress, by the time it comes, and it must not take them back, take the focus or hide what another form said.
  let writing = $state(false);
  let written = $state<string>();
  let refused = $state<string>();
  let broken = $state<App.Error | null>(null);
  const idea = $derived(reply ?? written);

  type Written = { reply: string };
  type Refused = { errors: Record<string, string> };
  const submit: SubmitFunction<Written, Refused> = () => {
    writing = true;
    refused = undefined;
    broken = null;
    return async ({ result }) => {
      writing = false;
      if (result.type === 'success') written = result.data?.reply;
      else if (result.type === 'failure') refused = result.data?.errors.form;
      else if (result.type === 'error') broken = result.error;
      else await applyAction(result);
    };
  };
  const submitted = fromAction(enhance<Written, Refused>, () => submit);
</script>

<section class="card stack" aria-labelledby="reply-title" aria-live="polite">
  <h2 id="reply-title">Reply idea</h2>
  {#if idea}
    <p class="reply">{idea}</p>
    {#if pastWork?.length}
      <p class="muted" id="past-work">Links to your past work, to add where they fit:</p>
      <ul aria-labelledby="past-work">
        {#each pastWork as link (link)}<li><a href={link} target="_blank" rel="noopener noreferrer">{link}</a></li>{/each}
      </ul>
    {/if}
  {:else}
    <p class="muted">Claude writes it from this find{pastWork ? ' and your business profile' : ''}, for you to edit and post yourself.{credits > 0 ? ` It takes ${credits} credit${credits === 1 ? '' : 's'}.` : ''}</p>
    {#if !pastWork}<p class="muted"><a href="/settings/business">Add your business profile</a> first for one that fits what you offer.</p>{/if}
    {#if refused}<p class="error" role="alert">{refused}</p>{/if}
    <BrokenForm error={broken} />
    <form method="POST" action="?/reply" {@attach submitted}>
      <button disabled={writing}>{writing ? 'Writing the reply idea…' : 'Write a reply idea'}</button>
    </form>
  {/if}
</section>

<style>
  p, ul { margin: 0; }
  .reply { white-space: pre-wrap; }
  .reply, a { overflow-wrap: anywhere; }
</style>
