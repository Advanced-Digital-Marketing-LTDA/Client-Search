<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { submitting } from '#lib/forms.js';
  import { pushState, turnOnPush, type PushState } from '#lib/push.js';
  let { data, form } = $props();
  let busy = $state(false);
  /** From the press of the button until the server has answered: only then is this device on. */
  let turningOn = $state(false);
  let browser = $state<PushState>();
  let problem = $state('');
  let subscription = $state('');
  let turnedOnForm: HTMLFormElement;
  const here = $derived(data.devices.find(device => device.here));
  /** Whether this browser takes the notifications the server sends it. It may have dropped them on its own. */
  const on = $derived(!turningOn && here !== undefined && here.endedAt === null && browser?.endpoint === here.endpoint);
  const day = (time: Date) => time.toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });

  const since = (device: { here: boolean; createdAt: Date }) => `${device.here ? 'this device, ' : ''}since ${day(device.createdAt)}`;

  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  async function look() {
    try {
      browser = await pushState(data.publicKey);
    } catch (error) {
      problem = `This browser’s notifications could not be checked: ${message(error)}`;
    }
  }
  onMount(look);

  /** Signs this browser up and sends what it answers to the server. The button is free again once that has ended. */
  async function turnOn() {
    busy = turningOn = true;
    problem = '';
    try {
      const answer = await turnOnPush(data.publicKey);
      await look();
      if (answer !== null) {
        subscription = answer;
        // Sent once the field holds it, even when it is what this browser answered before.
        await tick();
        turnedOnForm.requestSubmit();
        return;
      }
      if (!browser?.blocked) problem = 'Notifications were not allowed. Try again and choose Allow.';
    } catch (error) {
      problem = `This browser could not turn on notifications: ${message(error)}`;
    }
    busy = turningOn = false;
  }
</script>

<svelte:head><title>Notifications · ClientSearch</title></svelte:head>

<main class="narrow">
  <p><a href="/app">Back to your finds</a></p>
  <h1>Notifications</h1>
  <p>See new finds on your phone, your computer or in Telegram as they come in, even with ClientSearch closed.</p>
  {#if form?.errors}<p class="error" role="alert">{Object.values(form.errors)[0]}</p>{/if}
  {#if form?.turnedOff}<p class="success" role="status">Turned off.</p>{/if}

  <section class="card stack" aria-labelledby="here-heading">
    <h2 id="here-heading">This device</h2>
    {#if problem}<p class="error" role="alert">{problem}</p>{/if}
    {#if !browser}
      {#if !problem}<p class="muted" role="status">Checking this browser…</p>{/if}
    {:else if browser.missing === 'home-screen'}
      <p>On an iPhone or iPad, notifications work from the Home Screen. Tap Share, then Add to Home Screen. Open ClientSearch from there, sign in and come back to this page.</p>
    {:else if browser.missing === 'unsupported'}
      <p>This browser cannot show notifications. Open this page in Chrome, Edge, Firefox or Safari.</p>
    {:else if browser.blocked}
      <p>Notifications from ClientSearch are blocked. Allow them for this site in your browser’s settings, then reload this page.</p>
    {:else if on}
      <p class="success" role="status">On.</p>
    {:else}
      <p>{here ? 'This browser stopped taking notifications. Turn them on again to get them.' : 'Off.'}</p>
      <button class="primary" onclick={turnOn} disabled={busy}>{busy ? 'Turning on…' : 'Turn on notifications on this device'}</button>
    {/if}
    <form method="POST" action="?/on" hidden bind:this={turnedOnForm} {@attach submitting(sending => (busy = turningOn = sending))}><input type="hidden" name="subscription" value={subscription} /></form>
  </section>

  <section class="card stack" aria-labelledby="telegram-heading">
    <h2 id="telegram-heading">Telegram</h2>
    {#if form?.connected}<p class="success" role="status">Connected. New finds come to your chat with the bot.</p>{/if}
    {#if form?.disconnected}<p class="success" role="status">Disconnected.</p>{/if}
    {#if data.telegram.unreadable}
      <p class="error">Your bot’s token can no longer be read, so nothing comes to Telegram. Save it again under <a href="/settings/keys">Provider keys</a>.</p>
    {:else if !data.telegram.ready}
      <p>{#if data.telegram.own}Make a bot with <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> in Telegram and save its token under <a href="/settings/keys">Provider keys</a>.{:else}Telegram alerts are off on this server.{/if}</p>
    {/if}
    {#if data.telegram.chat}
      <p>Connected since {day(data.telegram.chat.createdAt)}.</p>
      {#if data.telegram.chat.endedAt}
        <p class="error">Your chat stopped taking messages on {day(data.telegram.chat.endedAt)}. Unblock the bot in Telegram, then connect again.</p>
      {:else if data.telegram.chat.failedAt}
        <p class="error">The last message could not be delivered on {day(data.telegram.chat.failedAt)}.</p>
      {/if}
      <form method="POST" action="?/disconnect" {@attach submitting(sending => (busy = sending))}><button disabled={busy}>Disconnect Telegram</button></form>
    {/if}
    {#if data.telegram.ready && (!data.telegram.chat || data.telegram.chat.endedAt)}
      {#if form?.link}
        {#if form.waiting}<p role="status">Your chat has not reached us yet. Open Telegram, press Start and try again.</p>{/if}
        <ol>
          <li><a href={form.link.address} target="_blank" rel="noopener noreferrer">Open @{form.link.bot} in Telegram</a></li>
          <li>Press Start there.</li>
          <li>Come back here and finish.</li>
        </ol>
        <form method="POST" action="?/check" {@attach submitting(sending => (busy = sending))}>
          <input type="hidden" name="bot" value={form.link.bot} />
          <input type="hidden" name="code" value={form.link.code} />
          <button class="primary" disabled={busy}>I pressed Start in Telegram</button>
        </form>
      {:else}
        <form method="POST" action="?/connect" {@attach submitting(sending => (busy = sending))}><button class="primary" disabled={busy}>Connect Telegram</button></form>
      {/if}
    {/if}
  </section>

  <section class="card stack" aria-labelledby="searches-heading">
    <h2 id="searches-heading">Searches that notify you</h2>
    {#if data.notifying.length > 0}
      <ul>{#each data.notifying as { name, paused }, at (at)}<li>{name}{#if paused} <span class="muted">paused, so it finds nothing new</span>{/if}</li>{/each}</ul>
    {:else}
      <p>{data.searches === 0 ? 'You have no searches yet.' : 'None of your searches notifies you.'}</p>
    {/if}
    <p>{#if data.searches === 0}<a href="/app/searches/new">Build your first search</a>{:else}<a href="/app/searches">Choose in each search’s settings</a>{/if}</p>
    {#if data.clients.length > 0}
      <h3>Clients whose daily sales tasks notify you</h3>
      <ul>{#each data.clients as name, at (at)}<li>{name}</li>{/each}</ul>
      <p><a href="/app/clients">See your clients</a></p>
    {/if}
  </section>

  <section class="card stack" aria-labelledby="devices-heading">
    <h2 id="devices-heading">Devices with notifications on</h2>
    {#each data.devices as device (device.id)}
      <form method="POST" action="?/off" class="bar" {@attach submitting(sending => (busy = sending))}>
        <input type="hidden" name="device" value={device.id} />
        <div>
          <strong>{device.name}</strong> <span class="muted">{since(device)}</span>
          {#if device.endedAt}
            <p class="error">It stopped taking notifications on {day(device.endedAt)}. Turn them on again there.</p>
          {:else if device.failedAt}
            <p class="error">The last notification could not be delivered on {day(device.failedAt)}.</p>
          {/if}
        </div>
        <button disabled={busy} aria-label="Turn off on {device.name}, {since(device)}">Turn off on {device.name}</button>
      </form>
    {:else}
      <p class="muted">None yet. Signing out of a device turns off its notifications too.</p>
    {/each}
  </section>
</main>

<style>
  section p, section ul, section ol { margin: 0; }
  li { overflow-wrap: anywhere; }
</style>
