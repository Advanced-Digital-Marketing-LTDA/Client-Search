<script lang="ts">
  import { submitting } from '#lib/forms.js';

  interface Props {
    values: Record<string, string>;
    errors: Record<string, string>;
    submit: string;
    busyLabel: string;
  }
  let { values, errors, submit, busyLabel }: Props = $props();
  let busy = $state(false);

  const areas = [
    ['summary', 'What happened'],
    ['dataAffected', 'Personal data affected'],
    ['risks', 'Risks to the people affected'],
    ['measures', 'Measures taken to stop it and limit harm'],
    ['decisionReason', 'Why it is or is not reported to the ANPD'],
    ['delayReason', 'Why any notice was late']
  ] as const;
  const times = [
    ['occurredAt', 'When it happened, if known'],
    ['discoveredAt', 'When it was discovered'],
    ['reportedToAnpdAt', 'When the ANPD was told'],
    ['usersNotifiedAt', 'When the people affected were told']
  ] as const;
</script>

{#if errors.form}<p class="error" role="alert">{errors.form}</p>{/if}
<form method="POST" class="card stack" {@attach submitting(on => (busy = on))}>
  <p class="muted">Times are Brasília time.</p>
  {#each times as [name, label] (name)}
    <label>{label} <input {name} type="datetime-local" required={name === 'discoveredAt'} value={values[name] ?? ''} /></label>
    {#if errors[name]}<p class="error">{errors[name]}</p>{/if}
  {/each}
  {#each areas as [name, label] (name)}
    <label>{label} <textarea {name} rows="3" maxlength="4000" required={name !== 'decisionReason' && name !== 'delayReason'} value={values[name] ?? ''}></textarea></label>
    {#if errors[name]}<p class="error">{errors[name]}</p>{/if}
  {/each}
  <label>People affected, if known <input name="peopleAffected" type="number" min="0" step="1" value={values.peopleAffected ?? ''} /></label>
  {#if errors.peopleAffected}<p class="error">{errors.peopleAffected}</p>{/if}
  <label
    >Report to the ANPD
    <select name="decision" value={values.decision ?? 'undecided'}>
      <option value="undecided">Not decided yet</option>
      <option value="report">Report it</option>
      <option value="no_report">Do not report it</option>
    </select>
  </label>
  {#if errors.decision}<p class="error">{errors.decision}</p>{/if}
  <button class="primary" disabled={busy}>{busy ? busyLabel : submit}</button>
</form>
