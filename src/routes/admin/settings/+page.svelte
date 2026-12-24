<script lang="ts">
  import Table from '#lib/components/Table.svelte';
  let { data } = $props();
  type Group = (typeof data.web)[number];
  type Setting = Group['settings'][number];
  const SHOWN = { set: 'Set', missing: 'Missing', wrong: 'Wrong' } as const;
  const shownAt = (at: Date) => `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const sayOf = ({ state, problem }: Setting) => (problem === null ? SHOWN[state] : `${SHOWN[state]}: ${problem}`);
  const wrongIn = (groups: readonly Group[]) => groups.flatMap(group => group.settings.filter(setting => setting.problem !== null));
  const wrong = $derived(wrongIn(data.web).length + wrongIn(data.worker?.groups ?? []).length);
</script>

{#snippet settings(title: string, id: string, groups: readonly Group[])}
  <section class="card stack" aria-labelledby={id}>
    <h2 {id}>{title}</h2>
    {#if groups.length === 0}
      <p>No setting is missing or wrong here.</p>
    {:else}
      <Table>
        <thead><tr><th scope="col">For</th><th scope="col">Turns on</th><th scope="col">Now</th><th scope="col">Settings</th></tr></thead>
        <tbody>
          {#each groups as group (group.name)}
            <tr>
              <th scope="row">{group.name}</th>
              <td>{group.turnsOn}</td>
              <td>{group.on ? 'On' : 'Off'}</td>
              <td>
                <ul>
                  {#each group.settings as setting (setting.name)}<li class={{ error: setting.problem !== null }}><code>{setting.name}</code> {sayOf(setting)}</li>{/each}
                </ul>
              </td>
            </tr>
          {/each}
        </tbody>
      </Table>
    {/if}
  </section>
{/snippet}

<svelte:head><title>Server settings · ClientSearch</title></svelte:head>

<main class="stack">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Server settings</h1>
  <p>The server runs without these. What each one turns on stays off until it is set. Change them in the environment variables where the server runs, then deploy again.</p>
  {#if data.mode === 'self-hosted'}<p>Provider keys are not set here: each user of this server saves them under <a href="/settings/keys">Provider keys</a>.</p>{/if}
  {#if wrong > 0}<p class="error" role="alert">{wrong === 1 ? '1 setting needs' : `${wrong} settings need`} fixing.</p>{/if}
  {#if data.mismatches.length > 0}
    <section class="card stack" aria-labelledby="mismatches">
      <h2 id="mismatches">Set differently on the web server and the worker</h2>
      <ul>{#each data.mismatches as mismatch (mismatch)}<li class="error">{mismatch}</li>{/each}</ul>
      <p>Give both the same values, or part of the work does not run.</p>
    </section>
  {/if}
  {#if data.failing.length > 0}
    <section class="card stack" aria-labelledby="failing">
      <h2 id="failing">Services that failed the last run</h2>
      <ul>
        {#each data.failing as service (service.name)}<li class="error">{service.name}, {shownAt(service.at)}: {service.error}</li>{/each}
      </ul>
    </section>
  {/if}
  {@render settings('Web server', 'web', data.web)}
  {#if data.worker !== null && data.workerDown}<p class="error" role="alert">The worker is not running, so no search runs. Its log says why.</p>{/if}
  {#if data.worker === null}
    <section class="card stack" aria-labelledby="worker"><h2 id="worker">Worker</h2><p class="error">The worker has not started yet, so no search runs.</p></section>
  {:else}
    {@render settings(`Worker, as it started ${shownAt(data.worker.recordedAt)}`, 'worker', data.worker.groups)}
  {/if}
</main>

<style>
  ul { margin: 0; padding: 0; list-style: none; }
  li { overflow-wrap: anywhere; }
</style>
