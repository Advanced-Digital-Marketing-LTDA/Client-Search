<script lang="ts">
  let { data } = $props();
</script>

<svelte:head>
  <title>ClientSearch</title>
  <meta name="description" content="Find public posts, jobs and gigs where someone wants to hire, scored by AI, with a link and a reply idea." />
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main>
  <header class="hero">
    <h1>ClientSearch</h1>
    <p class="lead">Find people asking to hire someone like you on Reddit, X, job boards, forums and the open web. Each find is scored by AI and comes with a link and a reply idea. You reply from your own account.</p>
    <p class="actions">
      {#if data.signedIn}
        <a class="button primary" href="/app">Open ClientSearch</a>
      {:else}
        <a class="button primary" href="/signup">Create your account</a>
        <a class="button" href="/signin">Sign in</a>
      {/if}
      {#if data.sells}<a class="button" href="/pricing">See the pricing</a>{/if}
    </p>
  </header>
  <section class="points" aria-label="How it works">
    <div class="card"><h2>Search</h2><p>Describe what you sell. ClientSearch writes the phrases buyers use and searches the sites you pick.</p></div>
    <div class="card"><h2>Score</h2><p>AI rates each post by how likely the writer is to hire, and hides sellers and job seekers.</p></div>
    <div class="card"><h2>Reply</h2><p>Open a find to get a reply idea, then answer on the site with your own account.</p></div>
  </section>
  <p><a href="/install">Get the app for your phone</a></p>
</main>

<style>
  .hero { padding: 2rem 0 1rem; }
  h1 { font-size: clamp(2rem, 5vw, 3rem); margin: 0 0 .75rem; }
  .lead { font-size: 1.15rem; max-width: 42rem; color: var(--muted); }
  .actions { display: flex; flex-wrap: wrap; gap: .75rem; }
  .points { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); }
  h2 { margin-top: 0; font-size: 1.15rem; }
</style>
