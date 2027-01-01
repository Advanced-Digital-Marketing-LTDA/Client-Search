<script lang="ts">
  import BrokenForm from './BrokenForm.svelte';
  import ClockFields from './ClockFields.svelte';
  import EstimateCard from '#lib/components/EstimateCard.svelte';
  import RefusedFields from '#lib/components/RefusedFields.svelte';
  import SearchPreview from '#lib/components/SearchPreview.svelte';
  import { submitting } from '#lib/forms.js';
  import { asksTheSame, creditsBySite, expectedFinds, monthlyEstimate, phrasesEachRun, queryCredits } from '#lib/search/estimate.js';
  import { phrasesIn } from '#lib/search/phrases.js';
  import { MOST_SUBREDDITS, subredditIn } from '#lib/search/subreddits.js';
  import type { RatedExample } from '#lib/server/ai/score.js';
  import type { Preview } from '#lib/server/preview.js';
  import type { Builder, SearchValues } from '#lib/server/search-builder.js';

  type Sent = { values?: SearchValues; errors?: Record<string, string>; drafted?: 'phrases' | 'pain points'; preview?: Preview } | null;
  let { builder, form, saveLabel }: { builder: Builder; form: Sent; saveLabel: string } = $props();

  // What the server sent back, or the search as it is saved, until the user changes a field.
  const start = $derived(form?.values ?? builder.values);
  let name = $derived(start.name);
  let language = $derived(start.language);
  let sells = $derived(start.sells);
  let offer = $derived(start.offer);
  let audience = $derived(start.audience);
  let painPoints = $derived(start.painPoints);
  let charges = $derived(start.charges);
  let minBudgets = $derived(start.minBudgets);
  let phrases = $derived(start.phrases);
  let rotates = $derived(start.rotates);
  let exclusions = $derived(start.exclusions);
  let sites = $derived(start.sites);
  let subreddits = $derived(start.subreddits);
  let providers = $derived(start.providers);
  let lookBack = $derived(start.lookBack);
  let frequency = $derived(start.frequency);
  let minScore = $derived(start.minScore);
  let emailFrequency = $derived(start.emailFrequency);
  let emailHour = $derived(start.emailHour);
  let emailWeekday = $derived(start.emailWeekday);
  let emailTimeZone = $derived(start.emailTimeZone);
  let notify = $derived(start.notify);
  let client = $derived(start.client);
  /** Every find marked in a preview, the latest first. */
  let marks = $derived(JSON.parse(start.examples) as RatedExample[]);

  let busy = $state(false);
  /** An error that would have replaced the page, and with it what was typed and the preview. */
  let broken = $state<App.Error | null>(null);
  /** The button that sent the form last. */
  let sent = $state<'draft' | 'draftPainPoints' | 'preview' | 'save'>('save');
  let phrasesBox: HTMLTextAreaElement;
  let painPointsBox: HTMLTextAreaElement;
  /** The draft button that was pressed last. */
  let drafter: HTMLButtonElement | undefined;
  const pressDraft = (what: 'draft' | 'draftPainPoints') => ({ currentTarget }: { currentTarget: HTMLButtonElement }) => {
    sent = what;
    drafter = currentTarget;
  };
  // Sending the form turned its fields off, which took the focus from the button. What was drafted comes next, or the first field to change, or the button to try again.
  $effect(() => {
    if (busy) return;
    if (form?.drafted === 'phrases' && sent === 'draft') phrasesBox.focus();
    if (form?.drafted === 'pain points' && sent === 'draftPainPoints') painPointsBox.focus();
    if (form?.errors && (sent === 'draft' || sent === 'draftPainPoints')) (drafter?.form?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? drafter)?.focus();
  });
  const errors = $derived(form?.errors ?? {});
  const phraseList = $derived(phrasesIn(phrases));
  /** Whether no engine or platform is picked besides the free ones, which are read all the time and for every phrase. */
  const freeOnly = $derived(providers.length === 0 && sites.length === 0);
  const names = $derived(Object.fromEntries(builder.providers.map(provider => [provider.id, provider.name])));
  /** The picked platforms the page knows: the form may send back one that is gone since, whose field then shows its error. */
  const knownSites = $derived(builder.siteGroups.flatMap(group => group.sites.map(site => site.id)).filter(id => sites.includes(id)));
  const subredditNames = $derived([...new Set(phrasesIn(subreddits).flatMap(line => subredditIn(line) ?? []))]);
  const suggested = $derived(subredditNames.length < MOST_SUBREDDITS ? builder.suggestedSubreddits.filter(({ name }) => !subredditNames.includes(name)) : []);
  let subredditsBox = $state<HTMLTextAreaElement>();
  /** Adds a suggested subreddit to the list. Its button goes, so the list takes the focus. */
  const addSubreddit = (name: string) => {
    subreddits = [...phrasesIn(subreddits), `r/${name}`].join('\n');
    subredditsBox?.focus();
  };
  /** The search as an estimate counts it, on these engines. */
  const searchOn = (picked: readonly string[]) => ({
    everyMs: builder.frequencies.find(each => each.id === frequency)?.ms ?? Infinity,
    providers: builder.providers.filter(provider => picked.includes(provider.id)),
    sites: knownSites,
    subreddits: subredditNames
  });
  const estimateOf = (picked: readonly string[]) => monthlyEstimate({ ...searchOn(picked), phrases: phrasesEachRun(phraseList.length, rotates) });
  const estimate = $derived(estimateOf(providers));
  const queries = $derived(queryCredits({ ...searchOn(providers), language, phrases: phraseList, exclusions: phrasesIn(exclusions), rotating: rotates ? 'this search' : null }));
  // The last preview stays on the page through a later draft or a refused save, since a workspace may have only one.
  let last: { preview: Preview; values: SearchValues } | undefined;
  const shown = $derived.by(() => {
    if (form?.preview && form.values) last = { preview: form.preview, values: form.values };
    return last;
  });
  const expected = $derived.by(() => {
    if (!shown || !asksTheSame(shown.values, { language, sells, offer, audience, painPoints, charges, minBudgets, phrases, exclusions, sites, subreddits, providers })) return null;
    return expectedFinds(shown.preview, Number(minScore));
  });
  /** What one provider takes in a run, or would take if it were picked too. */
  const perRun = (id: string) => estimateOf([...new Set([...providers, id])]).providers.find(provider => provider.id === id)!;
  const costOf = (provider: Builder['providers'][number]) => {
    const { searchesPerRun, creditsPerRun } = perRun(provider.id);
    const searches = `${searchesPerRun} ${searchesPerRun === 1 ? 'search' : 'searches'} a run`;
    return builder.takesCredits && provider.perPost === 0 ? `${searches}, ${creditsPerRun} ${creditsPerRun === 1 ? 'credit' : 'credits'}` : searches;
  };
  /** How many credits each search on a provider takes, as a multiple of one. */
  const multipleOf = ({ perCall, perOpenCall, perPost }: Builder['providers'][number]) => {
    if (perPost > 0) return `${perPost}× credits for each X post read`;
    const bySite = creditsBySite(perCall);
    if (bySite) return bySite.map(({ name, credits }) => `${credits}× credits on ${name}`).join(', ');
    return perOpenCall === perCall ? `${perCall}× credits` : `${perCall}× credits, ${perOpenCall}× on the open web`;
  };
  const REFUSED = { draft: 'Nothing was drafted', draftPainPoints: 'Nothing was drafted', preview: 'Nothing was previewed', save: 'The search was not saved' };
  const describedBy = (field: string, ...others: string[]) => [...others, ...(errors[field] ? [`${field}-error`] : [])].join(' ') || undefined;
</script>

{#snippet errorOf(field: string)}
  {#if errors[field]}<p class="error" id="{field}-error">{errors[field]}</p>{/if}
{/snippet}
{#snippet alertOf(field: string)}
  {#if errors[field]}<p class="error" role="alert">{errors[field]}</p>{/if}
{/snippet}
<!-- Beside the button that was pressed, where its user still looks. -->
{#snippet brokenAfter(button: typeof sent)}
  {#if sent === button}<BrokenForm error={broken} />{/if}
{/snippet}
{#snippet drafting({ button, action, what, field, label, hint }: { button: 'draft' | 'draftPainPoints'; action: string; what: 'phrases' | 'pain points'; field: 'phrases' | 'painPoints'; label: string; hint: string })}
  {#if builder.claudeOn}
    <p class="muted">{hint}</p>
    <div><button formaction={action} formnovalidate disabled={busy} onclick={pressDraft(button)}>{busy && sent === button ? 'Drafting…' : label}</button></div>
  {/if}
  {@render alertOf(button)}
  {@render brokenAfter(button)}
  {#if form?.drafted === what}<p class="success" role="status">Drafted {phrasesIn(form.values?.[field] ?? '').length} {what}. Edit them before you save.</p>{/if}
{/snippet}

<form
  method="POST"
  action="?/save"
  class="builder"
  {@attach submitting(on => (busy = on), error => (broken = error))}
>
  <!-- The first submit button is the one Enter presses in a field, so saving comes before drafting. -->
  <button class="sr-only" tabindex="-1" aria-hidden="true" disabled={busy} onclick={() => (sent = 'save')}>{saveLabel}</button>

  <fieldset class="card stack" disabled={busy}>
    <legend>1. Describe the offer</legend>
    <label>Search name <input name="name" bind:value={name} maxlength="100" required aria-invalid={errors.name ? 'true' : undefined} aria-describedby={describedBy('name')} /></label>
    {@render errorOf('name')}
    <div role="radiogroup" aria-label="This search sells" aria-describedby={describedBy('sells')} class="choices">
      <span class="muted" aria-hidden="true">This search sells</span>
      {#each builder.offerKinds as kind (kind.id)}
        <label class="choice"><input type="radio" name="sells" value={kind.id} bind:group={sells} /> {kind.label}</label>
      {/each}
    </div>
    {@render errorOf('sells')}
    <label>What you sell and where <textarea name="offer" rows="3" bind:value={offer} maxlength={builder.offerLimit} required aria-invalid={errors.offer ? 'true' : undefined} aria-describedby={describedBy('offer', 'offer-hint')}></textarea></label>
    <p class="muted" id="offer-hint">{sells === 'product' ? 'One product for each search works best. Say what it does and its price.' : 'One offer for each search works best. Name the city or region, or say “remote”.'}</p>
    {@render errorOf('offer')}
    <label>Who it is for <textarea name="audience" rows="2" bind:value={audience} maxlength={builder.audienceLimit} required aria-invalid={errors.audience ? 'true' : undefined} aria-describedby={describedBy('audience', 'audience-hint')}></textarea></label>
    <p class="muted" id="audience-hint">Name everyone whose posts count, also when someone else pays, such as “channel owners, and viewers tired of abusive comments”.</p>
    {@render errorOf('audience')}
    {@render drafting({ button: 'draftPainPoints', action: '?/painPoints', what: 'pain points', field: 'painPoints', label: 'Draft pain points', hint: 'Claude can draft the pain points from what you sell and who it is for. Its draft replaces the list.' })}
    <label>Pain points it solves, one on each line <textarea name="painPoints" rows="4" bind:value={painPoints} bind:this={painPointsBox} required aria-invalid={errors.painPoints ? 'true' : undefined} aria-describedby={describedBy('painPoints', 'painPoints-hint')}></textarea></label>
    <p class="muted" id="painPoints-hint">A post by someone it is for that tells of one of these scores high, even when it asks for nothing.</p>
    {@render errorOf('painPoints')}
    <div role="radiogroup" aria-label="How you charge" aria-describedby={describedBy('charges')} class="choices">
      <span class="muted" aria-hidden="true">How you charge</span>
      {#each builder.chargeKinds as kind (kind.id)}
        <label class="choice"><input type="radio" name="charges" value={kind.id} bind:group={charges} /> {kind.label}</label>
      {/each}
    </div>
    {@render errorOf('charges')}
    <label>Smallest budgets you take, one on each line (optional) <textarea name="minBudgets" rows="3" bind:value={minBudgets} aria-invalid={errors.minBudgets ? 'true' : undefined} aria-describedby={describedBy('minBudgets', 'minBudgets-hint')}></textarea></label>
    <p class="muted" id="minBudgets-hint">{charges === 'free_build' ? 'Set one for your plan, such as $100 per month, and one for one-off work, such as $1,000 per project.' : 'Use any unit, such as $50 per design, $100 per month or $1,000 per project.'} Write $ for US dollars, R$ for reais or € for euros; an amount with no sign is in US dollars. A find that pays less for the same unit in the same currency is left out of your list and alerts. A new unit or currency counts for finds from then on.</p>
    {@render errorOf('minBudgets')}
  </fieldset>

  <fieldset class="card stack" disabled={busy}>
    <legend>2. Review buyer phrases</legend>
    <label>Language to search in
      <select name="language" bind:value={language} aria-invalid={errors.language ? 'true' : undefined} aria-describedby={describedBy('language', 'language-hint')}>{#each builder.languages as each (each.id)}<option value={each.id}>{each.label}</option>{/each}</select>
    </label>
    <p class="muted" id="language-hint">This search looks for posts in this language, so write its phrases in it too. Posts in other languages score 0. New searches start with the one in your <a href="/settings/language">settings</a>.</p>
    {@render errorOf('language')}
    {@render drafting({ button: 'draft', action: '?/draft', what: 'phrases', field: 'phrases', label: marks.length > 0 ? 'Redraft phrases from your marks' : 'Draft phrases', hint: 'Claude can draft them from all of step 1, in the language you picked. Its draft replaces both lists.' })}
    <label>Phrases a buyer would write, one on each line <textarea name="phrases" rows="10" bind:value={phrases} bind:this={phrasesBox} required aria-invalid={errors.phrases ? 'true' : undefined} aria-describedby={describedBy('phrases', 'phrases-hint')}></textarea></label>
    <p class="muted" id="phrases-hint">{phraseList.length} of at most {builder.mostPhrases}. {freeOnly ? 'The free platforms are searched for each one.' : `${rotates ? 'Each run searches one phrase' : 'Every run searches each phrase'} on the platforms you pick.`}</p>
    {@render errorOf('phrases')}
    <label class="choice"><input type="checkbox" name="rotates" bind:checked={rotates} aria-invalid={errors.rotates ? 'true' : undefined} aria-describedby={describedBy('rotates', 'rotates-hint')} /> Rotate keywords</label>
    <p class="muted" id="rotates-hint">Each run searches only the next phrase in your list and starts over after the last, so it takes fewer paid searches. Bluesky, Hacker News and Mastodon are still searched for every phrase, free.</p>
    {@render errorOf('rotates')}
    <label>Leave out posts that say, one on each line <textarea name="exclusions" rows="5" bind:value={exclusions} aria-invalid={errors.exclusions ? 'true' : undefined} aria-describedby={describedBy('exclusions', 'exclusions-hint')}></textarea></label>
    <p class="muted" id="exclusions-hint">Search engines’ results are checked by their title, since their text may quote a seller’s reply to a buyer. One without a title is checked by its text. Claude scores sellers low either way.</p>
    {@render errorOf('exclusions')}
  </fieldset>

  <fieldset class="card stack" disabled={busy} aria-describedby={describedBy('sites', 'platforms-hint', ...(sells === 'product' ? ['sites-hint'] : []))}>
    <legend>3. Pick platforms</legend>
    <div role="group" aria-label="Free platforms" aria-describedby="free-hint" class="choices">
      <span class="muted"><span aria-hidden="true">Free platforms.</span>{' '}<span id="free-hint">In every search. They need no search engine{builder.takesCredits ? ' and take no credits, but searches run only with a plan or a credit left' : ''}.</span></span>
      {#each builder.freePlatforms as platform (platform)}
        <label class="choice"><input type="checkbox" checked disabled /> {platform}</label>
      {/each}
    </div>
    <p class="muted" id="platforms-hint">With most search engines, each platform adds at least one search {rotates ? 'to every run' : 'for each phrase on every run'}{builder.takesCredits ? ', and searches take credits' : ''}.</p>
    {#if sells === 'product'}<p class="muted" id="sites-hint">Job and gig sites list work to be done. For product buyers, pick social sites, forums and the open web.</p>{/if}
    {#each builder.siteGroups as group (group.name)}
      <div role="group" aria-label={group.name} class="choices">
        <span class="muted" aria-hidden="true">{group.name}</span>
        {#each group.sites as site (site.id)}
          <label class="choice"><input type="checkbox" name="sites" value={site.id} bind:group={sites} /> {site.name}</label>
        {/each}
      </div>
    {/each}
    {@render errorOf('sites')}
    {#if sites.includes('reddit') || subreddits.trim() || errors.subreddits}
      <label id="subreddits">Subreddits to also search on their own, one on each line (optional) <textarea name="subreddits" rows="3" bind:value={subreddits} bind:this={subredditsBox} aria-invalid={errors.subreddits ? 'true' : undefined} aria-describedby={describedBy('subreddits', 'subreddits-hint')}></textarea></label>
      <p class="muted" id="subreddits-hint">Such as r/localseo. A search of all of Reddit returns only its first results, so posts in one subreddit can be missed. Each one adds a search {rotates ? 'to every run' : 'for each phrase on every run'} on each engine that searches Reddit{builder.takesCredits ? ', which takes its credits' : ''}.</p>
      {@render errorOf('subreddits')}
      {#if sites.includes('reddit') && suggested.length > 0}
        <div role="group" aria-label="Suggested subreddits" class="choices">
          <span class="muted" aria-hidden="true">This search found good posts in</span>
          {#each suggested as { name, finds } (name)}
            <div><button type="button" onclick={() => addSubreddit(name)}>Add r/{name} ({finds} good {finds === 1 ? 'post' : 'posts'})</button></div>
          {/each}
        </div>
      {/if}
    {/if}
    <div role="group" aria-label="Search engines" aria-describedby={describedBy('providers', ...(builder.takesCredits ? ['providers-hint'] : []))} class="choices">
      <span class="muted"><span aria-hidden="true">Search engines{builder.takesCredits ? '. ' : ''}</span>{#if builder.takesCredits}<span id="providers-hint">At 5×, one search takes 5 credits.</span>{/if}</span>
      {#each builder.providers.filter(provider => provider.on || providers.includes(provider.id)) as provider (provider.id)}
        <label class="choice"><input type="checkbox" name="providers" value={provider.id} bind:group={providers} /> <span>{provider.name}: {provider.unlocks}. {#if builder.takesCredits}<strong>{multipleOf(provider)}</strong>.{' '}{/if}<span class="muted">{costOf(provider)}</span></span></label>
      {:else}
        <p>{builder.takesCredits ? 'No search engine is available yet.' : 'No search engine has a key.'} {#if !builder.takesCredits}<a href="/settings/keys">Save a key</a> to turn one on, or search the free platforms alone{builder.claudeOn ? '' : ' with a Claude key, which scores what they find'}.{/if}</p>
      {/each}
    </div>
    {@render errorOf('providers')}
  </fieldset>

  <fieldset class="card stack" disabled={busy}>
    <legend>4. Set look-back and schedule</legend>
    <label>First search looks back over
      <select name="lookBack" bind:value={lookBack} aria-describedby={describedBy('lookBack')}>{#each builder.lookBacks as each (each.id)}<option value={each.id}>{each.label}</option>{/each}</select>
    </label>
    {@render errorOf('lookBack')}
    <label>Search again
      <select name="frequency" bind:value={frequency} aria-describedby={describedBy('frequency', 'frequency-hint')}>{#each builder.frequencies as each (each.id)}<option value={each.id}>{each.label}</option>{/each}</select>
    </label>
    <p class="muted" id="frequency-hint">{freeOnly ? 'The free platforms are read at least every 15 minutes, whatever you pick here. This counts once you pick a search engine.' : 'Each time it finds nothing to show you, it waits twice as long before the next search, for up to 2 to 3 weeks. Once it does, it is back to this. Emails keep their own times.'}</p>
    {@render errorOf('frequency')}
    <label>Lowest score to show, from 0 to 100 <input name="minScore" type="number" inputmode="numeric" min="0" max="100" step="1" bind:value={() => minScore, value => (minScore = String(value ?? ''))} required aria-invalid={errors.minScore ? 'true' : undefined} aria-describedby={describedBy('minScore', 'minScore-hint')} /></label>
    <p class="muted" id="minScore-hint">Claude scores how likely each post’s author is to {sells === 'product' ? 'buy what you sell' : 'hire for your offer'}, or how much they have a pain point it solves.{sells === 'service' ? ' A post that gives no budget scores 20 points lower.' : ''}</p>
    {@render errorOf('minScore')}
  </fieldset>

  <fieldset class="card stack" disabled={busy}>
    <legend>5. Preview and rate</legend>
    <input type="hidden" name="examples" value={JSON.stringify(marks)} />
    {#if freeOnly}
      <p class="muted">A preview shows what your search engines find. Pick a platform and a search engine to see one.</p>
    {:else if builder.canPreview}
      <p class="muted">See up to 20 finds before you save. {builder.takesCredits ? 'Your workspace gets one preview, free.' : 'It searches on your own keys.'} Mark each find, and Claude scores later ones by your marks.</p>
      <div><button formaction="?/preview" disabled={busy} onclick={() => (sent = 'preview')}>{busy && sent === 'preview' ? 'Searching…' : 'Preview this search'}</button></div>
    {:else if !shown}
      <p class="muted">Your workspace has had its free preview.</p>
    {/if}
    {@render alertOf('preview')}
    {@render brokenAfter('preview')}
    {#if shown}<SearchPreview preview={shown.preview} bind:marks mostMarks={builder.mostMarks} />{/if}
    {#if marks.length > 0}
      <p role="status">Claude scores this search’s finds by {marks.length} {marks.length === 1 ? 'find' : 'finds'} you marked.</p>
      <div><button type="button" onclick={() => (marks = [])}>Clear your marks</button></div>
    {/if}
    {@render errorOf('examples')}
  </fieldset>

  <fieldset class="card stack" disabled={busy}>
    <legend>6. Hear about new finds</legend>
    {#if builder.clients.length > 0 || client !== ''}
      <label>Client
        <select name="client" bind:value={client} aria-describedby={describedBy('client', 'client-hint')}>
          <option value="">None</option>
          {#if client !== '' && !builder.clients.some(each => each.id === client)}<option value={client}>A client you no longer have</option>{/if}
          {#each builder.clients as each (each.id)}<option value={each.id}>{each.name}</option>{/each}
        </select>
      </label>
      <p class="muted" id="client-hint">The best finds become its <a href="/app/clients" target="_blank" rel="noopener noreferrer">daily sales tasks</a>. The search then sends no alerts of its own.</p>
      {@render errorOf('client')}
    {/if}
    <div class="stack" hidden={client !== ''}>
      <label class="choice"><input type="checkbox" name="notify" bind:checked={notify} aria-describedby="notify-hint" /> Notify me</label>
      <p class="muted" id="notify-hint">On each phone, computer and Telegram chat you turn on in <a href="/settings/notifications" target="_blank" rel="noopener noreferrer">Notifications</a>.</p>
      <label>Email me new finds
        <select name="emailFrequency" bind:value={emailFrequency} aria-describedby={describedBy('emailFrequency', 'emailFrequency-hint')}><option value="">Never</option>{#each builder.emailFrequencies as each (each.id)}<option value={each.id}>{each.label}</option>{/each}</select>
      </label>
      <p class="muted" id="emailFrequency-hint">Only finds at or above your lowest score and smallest budgets, each one once. Emails cost no credits.</p>
      {@render errorOf('emailFrequency')}
      <div class="stack" hidden={emailFrequency !== '7d'}>
        <label>Day
          <select name="emailWeekday" bind:value={emailWeekday} aria-describedby={describedBy('emailWeekday')}>{#each builder.weekdays as day, at (day)}<option value={String(at)}>{day}</option>{/each}</select>
        </label>
        {@render errorOf('emailWeekday')}
      </div>
      <div class="stack" hidden={emailFrequency !== '1d' && emailFrequency !== '7d'}>
        <ClockFields names={{ hour: 'emailHour', timeZone: 'emailTimeZone' }} hours={builder.hours} timeZones={builder.timeZones} bind:hour={emailHour} bind:timeZone={emailTimeZone} {errors} />
      </div>
    </div>
  </fieldset>

  {#if builder.saved}<p class="muted">Phrases, platforms or a schedule you change start with a first search over the look-back again.</p>{/if}

  <EstimateCard {estimate} {queries} {names} takesCredits={builder.takesCredits} others={builder.others} {expected} />

  <RefusedFields {errors} besides={['draft', 'draftPainPoints', 'preview', 'form']} refused={REFUSED[sent]} />
  {@render alertOf('form')}
  {@render brokenAfter('save')}
  <div><button class="primary" disabled={busy} onclick={() => (sent = 'save')}>{busy && sent === 'save' ? 'Saving…' : saveLabel}</button></div>
</form>

<style>
  textarea { resize: vertical; }
</style>
