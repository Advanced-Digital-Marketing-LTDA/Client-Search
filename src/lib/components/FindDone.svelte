<script lang="ts">
  import { untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { ACTION_NAMES, ago } from '#lib/finds.js';
  import type { DoneFields } from '#lib/server/actions.js';

  interface Props {
    find: { action: (DoneFields & { doneAt: Date }) | null; reportedAs: string | null; forClient: string | null };
    clients: { id: string; name: string }[];
    now: Date;
    /** What a refused save typed, when the page itself was loaded with the refusal. */
    typed: Record<string, string> | undefined;
    errors: Record<string, string>;
    busy: boolean;
    submitted: Attachment<HTMLFormElement>;
  }
  let { find, clients, now, typed, errors, busy, submitted }: Props = $props();

  const action = $derived(find.action);
  // Read once, so nothing else on the page that saves takes away what the user is typing here.
  let fields = $state(untrack(() => ({ type: find.action?.type ?? '', client: (find.action ? find.action.clientId : find.forClient) ?? '', link: find.action?.ownUrl ?? '', ...typed })));
  const described = (name: string) => ({ 'aria-invalid': errors[name] ? ('true' as const) : undefined, 'aria-describedby': errors[name] ? `${name}-error` : undefined });
  const clientName = $derived(clients.find(({ id }) => id === action?.clientId)?.name);
</script>

{#snippet problem(name: string)}
  {#if errors[name]}<p class="error" id="{name}-error" role="alert">{errors[name]}</p>{/if}
{/snippet}

<section class="card stack" id="done" aria-labelledby="done-title">
  <h2 id="done-title">{action ? 'Done' : 'Mark done'}</h2>
  {#if action}
    <p>{ACTION_NAMES[action.type]}{clientName ? ` for ${clientName}` : ''}, {ago(action.doneAt, now)}.</p>
    {#if action.ownUrl}<p><a href={action.ownUrl} target="_blank" rel="noopener noreferrer nofollow">Open yours</a></p>{/if}
  {:else}
    <p class="muted">Once you commented, bid or wrote to them, record it here.</p>
  {/if}
  {#if find.reportedAs !== null}
    <p class="muted">It is in the final report of {find.reportedAs}, so it stays as it is.</p>
  {:else}
    <form method="POST" action="?/done" class="stack" {@attach submitted}>
      <label>
        What you did
        <select name="type" bind:value={fields.type} required {...described('type')}>
          <option value="" disabled>Pick one</option>
          {#each Object.entries(ACTION_NAMES) as [type, name] (type)}<option value={type}>{name}</option>{/each}
        </select>
      </label>
      {@render problem('type')}
      {#if clients.length > 0}
        <label>
          Client
          <select name="client" bind:value={fields.client} {...described('client')}>
            <option value="">No client</option>
            {#each clients as client (client.id)}<option value={client.id}>{client.name}</option>{/each}
          </select>
        </label>
      {/if}
      {@render problem('client')}
      <label>Link to your own comment, bid or post (optional)<input name="link" type="url" maxlength="2000" bind:value={fields.link} {...described('link')} /></label>
      {@render problem('link')}
      <button class="primary" disabled={busy}>{action ? 'Save what you did' : 'Mark done'}</button>
    </form>
    {#if action}
      <form method="POST" action="?/undo" {@attach submitted}><button disabled={busy}>Undo: this is not done</button></form>
    {/if}
  {/if}
</section>

<style>
  p { margin: 0; }
</style>
