<script lang="ts">
  import { submitting } from '#lib/forms.js';
  let { data, form } = $props();
  let busy = $state('');
  const track = (which: string) => submitting(on => (busy = on ? which : ''));
  const savedOn = (iso: string) => new Date(iso).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
  const ownKeys = $derived(data.providers.filter(row => row.source === 'workspace'));
  const appKeys = $derived(data.providers.filter(row => row.source === 'app'));
  const statusOf = (provider: { savedAt: string | null; unreadable: boolean }): string => {
    if (provider.savedAt === null) return 'Off: no key saved.';
    if (provider.unreadable) return `Off: the key saved ${savedOn(provider.savedAt)} can’t be read any more. Save it again.`;
    return `On: key saved ${savedOn(provider.savedAt)}.`;
  };
  /** A field's error, shown only on the provider whose form was sent. */
  const errorOf = (provider: string, field: string): string | undefined => (form?.values?.provider === provider ? form.errors?.[field] : undefined);
  const typed = $derived<Record<string, string>>(form?.values ?? {});
  const errors = $derived<Record<string, string>>(form?.errors ?? {});
  /** The two kinds of work Claude does, with what each picks. */
  const WORK = [
    { id: 'reading', title: 'Reading posts', does: 'Scores your finds and picks ordinary posts to answer.' },
    { id: 'writing', title: 'Writing', does: 'Drafts your searches and writes reply ideas.' }
  ] as const;
</script>

{#snippet removeForm(provider: { id: string; name: string })}
  <form method="POST" action="?/remove" {@attach track(`remove-${provider.id}`)}>
    <input type="hidden" name="provider" value={provider.id} />
    <button class="danger" disabled={busy !== ''}>{busy === `remove-${provider.id}` ? 'Removing…' : `Remove ${provider.name} key`}</button>
  </form>
{/snippet}

{#snippet pick(field: string, work: string, label: string, names: Record<string, string>, picked: string)}
  <label>
    <span class="sr-only">{work}</span>
    {label}
    <select name={field} value={typed[field] ?? picked} aria-invalid={errors[field] ? 'true' : undefined} aria-describedby={errors[field] ? `${field}-error` : undefined}>
      {#each Object.entries(names) as [id, name] (id)}<option value={id}>{name}</option>{/each}
    </select>
  </label>
  {#if errors[field]}<p class="error" id="{field}-error">{errors[field]}</p>{/if}
{/snippet}

<svelte:head><title>Provider keys · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Provider keys</h1>
  {#if data.plan === null}
    <p>Only the workspace’s owner can see and change its provider keys.</p>
  {:else}
    {#if data.plan === 'hosted'}
      <p>Your plan runs searches and AI on ClientSearch’s own provider accounts and uses credits, so there are no keys to add.</p>
    {:else}
      <p>
        {data.plan === 'lifetime' ? 'Your lifetime plan runs' : 'This server runs'} searches and AI on the keys you save here. A source turns on once its key is saved. Keys are stored encrypted and never shown again after you save them.
      </p>
    {/if}
    {#if form?.errors?.form}<p class="error" role="alert">{form.errors.form}</p>{/if}
    {#if form?.saved}<p class="success" role="status">Saved the {data.providers.find(row => row.id === form.saved)?.name} key.</p>{/if}
    {#if form?.removed}<p class="success" role="status">Removed the {data.providers.find(row => row.id === form.removed)?.name} key.</p>{/if}

    {#if form?.models}<p class="success" role="status">Saved Claude’s models.</p>{/if}

    {#if data.claude}
      <section class="card stack" aria-labelledby="models-heading">
        <h2 id="models-heading">Claude’s models</h2>
        <p class="muted">Pick which model Claude uses on your key, and how hard it thinks. A bigger model or a higher effort costs more on your Anthropic account and takes longer.</p>
        {#if data.providers.some(row => row.id === 'anthropic' && row.on)}
        <form method="POST" action="?/models" {@attach track('models')}>
          {#each WORK as { id, title, does } (id)}
            <fieldset class="stack">
              <legend>{title}</legend>
              <p class="muted">{does}</p>
              {@render pick(`${id}Model`, title, 'Model', data.claude.modelNames, data.claude[id].model)}
              {@render pick(`${id}Effort`, title, 'Effort', data.claude.effortNames, data.claude[id].effort)}
            </fieldset>
          {/each}
          <button disabled={busy !== ''}>{busy === 'models' ? 'Trying them on your key…' : 'Save Claude’s models'}</button>
        </form>
        {:else}
          <p>Save your Claude key below, then pick its models here.</p>
        {/if}
      </section>
    {/if}

    {#each ownKeys as provider (provider.id)}
      <section class="card stack" aria-labelledby="{provider.id}-heading">
        <h2 id="{provider.id}-heading">{provider.name}</h2>
        <p class="muted">{provider.unlocks}</p>
        <p>{statusOf(provider)}</p>
        <form method="POST" action="?/save" class="stack" {@attach track(`save-${provider.id}`)}>
          <input type="hidden" name="provider" value={provider.id} />
          {#each provider.fields as field (field.id)}
            <label>
              <span class="sr-only">{provider.name}</span>
              {field.label}
              <input name={field.id} type="password" autocomplete="off" spellcheck="false" required aria-invalid={errorOf(provider.id, field.id) ? 'true' : undefined} aria-describedby={errorOf(provider.id, field.id) ? `${provider.id}-${field.id}-error` : undefined} />
            </label>
            {#if errorOf(provider.id, field.id)}<p class="error" id="{provider.id}-{field.id}-error">{errorOf(provider.id, field.id)}</p>{/if}
          {/each}
          <button disabled={busy !== ''}>{busy === `save-${provider.id}` ? 'Saving…' : `${provider.savedAt === null ? 'Save' : 'Replace'} ${provider.name} key`}</button>
        </form>
        {#if provider.savedAt !== null}{@render removeForm(provider)}{/if}
      </section>
    {/each}

    {#if appKeys.length > 0}
      <section class="card stack" aria-labelledby="app-keys-heading">
        <h2 id="app-keys-heading">{ownKeys.length > 0 ? 'Run on ClientSearch’s keys' : 'Sources'}</h2>
        <ul>
          {#each appKeys as provider (provider.id)}
            <li class="stack">
              <span>{provider.name}: {provider.unlocks}. {provider.on ? 'On.' : 'Off: not available yet.'}</span>
              {#if provider.savedAt !== null}
                <span>The key you saved {savedOn(provider.savedAt)} is not used on your plan.</span>
                {@render removeForm(provider)}
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  {/if}
</main>
