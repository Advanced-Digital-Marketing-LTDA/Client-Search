<script lang="ts">
  let { data } = $props();
</script>

<svelte:head>
  <title>Get the app · ClientSearch</title>
  <meta name="description" content="Put ClientSearch on your Android phone, iPhone, iPad or computer." />
</svelte:head>

<main>
  <p><a href="/">ClientSearch</a></p>
  <h1>Get the app</h1>
  <p class="lead">Read your finds and get notified of new ones on your phone. The app has everything the website has.</p>
  <div class="ways">
    <section class="card">
      <h2>Android</h2>
      {#if data.download}
        <p><a class="button primary" href={data.download}>Download for Android</a></p>
        <ol>
          <li>Open the downloaded file.</li>
          <li>If Android asks, allow your browser to install apps, then go back.</li>
          <li>Tap Install.</li>
        </ol>
        <p>Android 8 or later, with Chrome installed.</p>
      {:else}
        <ol>
          <li>Open this page in Chrome.</li>
          <li>Tap the ⋮ menu, then Add to Home screen.</li>
          <li>Tap Install.</li>
        </ol>
      {/if}
    </section>
    <section class="card">
      <h2>iPhone and iPad</h2>
      <ol>
        <li>Open this page in Safari.</li>
        <li>Tap Share, then Add to Home Screen.</li>
        <li>Tap Add.</li>
      </ol>
    </section>
    <section class="card">
      <h2>Computer</h2>
      <ol>
        <li>Open this page in Chrome or Edge.</li>
        <li>Click the install icon at the right of the address bar.</li>
        <li>Click Install.</li>
      </ol>
    </section>
  </div>
  <section class="card">
    <h2>Get notified</h2>
    <p>Open the app, sign in and turn notifications on under <a href="/settings/notifications">Notifications</a>.</p>
  </section>
</main>

<style>
  .lead { font-size: 1.15rem; color: var(--muted); }
  .ways { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr)); margin-bottom: 1rem; }
  h2 { margin-top: 0; }
  ol { padding-left: 1.25rem; }
</style>
