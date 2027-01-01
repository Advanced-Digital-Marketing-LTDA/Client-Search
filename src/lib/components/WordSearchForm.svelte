<script lang="ts">
  import type { Snippet } from 'svelte';
  import BrokenForm from '#lib/components/BrokenForm.svelte';
  import { submitting } from '#lib/forms.js';

  interface Props {
    /** What the form's heading says. */
    title: string;
    /** The countries to pick from, and the one of the newest search. */
    data: { countries: { id: string; label: string }[]; country: string };
    form: { errors?: Record<string, string>; values?: Record<string, string>; suggested?: number } | null;
    /** Whether a form of the page is being sent. */
    busy: boolean;
    kind: { label: string; placeholder: string; help: string };
    /** Told of the types of business to look at. Without it, the form does not ask for them. */
    typesHelp?: string;
    /** Whether the form asks for a place in the country. */
    asksPlace?: boolean;
    /** The words looked for, one on each line, and what one and many of them are called. */
    words: { label: string; help: string; one: string; many: string; required?: boolean; placeholder?: string; examples?: readonly string[] };
    /** What a search takes. */
    credits: Snippet;
  }

  /** The form that makes a search by words, which Claude can suggest. What was typed stays when a field is wrong. */
  let { title, data, form, busy = $bindable(), kind: kindField, typesHelp, asksPlace = true, words: wordsField, credits }: Props = $props();
  let broken = $state<App.Error | null>(null);
  let suggesting = $state(false);
  const errors = $derived(form?.errors ?? {});
  const values = $derived(form?.values ?? {});
  const lastCountry = $derived(data.country);
  let kind = $derived(values.kind ?? '');
  let businessTypes = $derived(values.businessTypes ?? '');
  let place = $derived(values.place ?? '');
  let country = $derived(values.country || lastCountry);
  let words = $derived(values.words ?? '');
  const lines = $derived(words.split('\n').filter(line => line.trim() !== ''));
  /** What tells a screen reader of a field: what is wrong with it, or else its help. */
  const told = (field: string, help?: string) => ({ 'aria-invalid': errors[field] ? ('true' as const) : undefined, 'aria-describedby': errors[field] ? `${field}-error` : help && `${field}-help` });
</script>

{#snippet below(field: string, help?: string)}
  {#if errors[field]}<p class="error" id="{field}-error" role="alert">{errors[field]}</p>{:else if help}<p class="muted" id="{field}-help">{help}</p>{/if}
{/snippet}

<form method="POST" action="?/add" class="card stack" {@attach submitting(on => (busy = on), error => (broken = error))}>
  <h2>{title}</h2>
  <BrokenForm error={broken} />
  <label>
    {kindField.label}
    <input name="kind" required maxlength="80" placeholder={kindField.placeholder} bind:value={kind} {...told('kind', kindField.help)} />
  </label>
  {@render below('kind', kindField.help)}
  {#if typesHelp}
    <label>
      Types of business, one on each line
      <textarea name="businessTypes" rows="3" placeholder={'dental clinic\nbrewery'} bind:value={businessTypes} {...told('businessTypes', typesHelp)}></textarea>
    </label>
    {@render below('businessTypes', typesHelp)}
  {/if}
  {#if asksPlace}
    <label>
      Place
      <input name="place" required maxlength="120" placeholder="Austin, TX" bind:value={place} {...told('place')} />
    </label>
    {@render below('place')}
  {/if}
  <label>
    Country
    <select name="country" required bind:value={country} {...told('country')}>
      <option value="">Pick a country</option>
      {#each data.countries as { id, label } (id)}<option value={id}>{label}</option>{/each}
    </select>
  </label>
  {@render below('country')}
  <label>
    {wordsField.label}
    <textarea name="words" rows="5" required={wordsField.required} placeholder={wordsField.placeholder} bind:value={words} {...told('words', wordsField.help)}></textarea>
  </label>
  {@render below('words', wordsField.help)}
  {#if wordsField.examples}
    <div class="examples">
      <p id="examples">Examples that found remote freelance or agency work in the United States. Press one to add it.</p>
      <ul aria-labelledby="examples">
        {#each wordsField.examples as example (example)}
          <li><button type="button" disabled={lines.includes(example)} onclick={() => (words = [...lines, example].join('\n'))} aria-label="Add {example}">{example}</button></li>
        {/each}
      </ul>
    </div>
  {/if}
  {#if form?.suggested !== undefined}<p class="success" role="status">Claude suggested {form.suggested} {form.suggested === 1 ? wordsField.one : wordsField.many}. Edit them before you search.</p>{/if}
  {@render credits()}
  <!-- Enter in a field presses the form's first button. -->
  <div class="actions">
    <button class="primary" disabled={busy} onclick={() => (suggesting = false)}>Search</button>
    <button formaction="?/suggest" formnovalidate disabled={busy} onclick={() => (suggesting = true)}>{busy && suggesting ? 'Suggesting…' : `Suggest ${wordsField.many}`}</button>
  </div>
</form>

<style>
  .stack :global(p) { margin: 0; }
  .examples { display: grid; gap: .5rem; }
  .examples ul { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0; padding: 0; list-style: none; }
  .examples button { overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
</style>
