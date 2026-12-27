<script lang="ts">
  import LegalPage from '#lib/components/LegalPage.svelte';
  import { dollars } from '#lib/finds.js';
  import { LIFETIME_CENTS, LIFETIME_PLACES, PLAN_CENTS, PLAN_CREDITS } from '#lib/pricing.js';
  const planCredits = PLAN_CREDITS.toLocaleString('en');
  let { data } = $props();
  const legal = $derived(data.legal);
</script>

<LegalPage title="Terms of Service" lang="en" version={data.version} versionLabel="Version" other={{ href: '/pt/termos', label: 'Em português', lang: 'pt-BR' }}>
  <p>These terms are an agreement between you and {legal.name} ({legal.id}), {legal.address}, which runs ClientSearch. You accept them on the page shown before you first use your account, and the app stays closed to you until you do. The <a href="/privacy">Privacy Policy</a> explains how we handle your data.</p>

  <h2>1. Who can use ClientSearch</h2>
  <p>You must be 18 or older and use ClientSearch for your business or work. You keep your sign-in details to yourself and are responsible for what happens under your account.</p>

  <h2>2. What ClientSearch does</h2>
  <p>ClientSearch asks search services for public posts, jobs and gigs where someone wants to hire, and shows you each one with a link. It never visits, logs in to or posts on the sites those are on. You open the link and reply from your own account on that site.</p>
  <p>Finds come from what the search services return. We do not check what the linked pages say, and a find is not a promise of work.</p>

  <p>Map search lists businesses from Google Maps for you to offer your services to. It shows what Google Maps says about each, and we do not check it. When you watch a map search, ClientSearch looks through its place once a day and takes credits for each business it reads that was not listed there before, up to the most you set, until you stop watching it.</p>
  <p>When you check websites, ClientSearch opens the homepage of each business and an AI scores its design by two pictures of it. The score is the AI’s opinion, and it can be wrong. Add only websites of businesses you may offer your services to.</p>
  <p>Instagram search lists companies from the public Instagram accounts Google shows. An AI picks them by what Google shows of each, and it can be wrong.</p>
  <p>Job search lists openings from the ads Google Jobs shows. An AI picks and sums them up by their text, and it can be wrong, so read the ad before you answer it.</p>

  <h2>3. How you may use it</h2>
  <ul>
    <li>Follow the rules of each site where you reply.</li>
    <li>Follow the law on marketing messages and calls where the person or business you contact is.</li>
    <li>Do not send spam, harass anyone you find, or contact a person who has asked you not to.</li>
    <li>Do not try to break into ClientSearch, overload it, or get around its limits.</li>
    <li>Do not resell or share access to your account.</li>
  </ul>
  <p>We may suspend an account that breaks these rules.</p>

  <h2>4. Your data</h2>
  <p>What you put into ClientSearch stays yours. We use it only to run the service for you, as the Privacy Policy describes. You can download a copy of it or delete your account at any time in <a href="/settings/privacy">Privacy settings</a>.</p>

  <h2>5. Plans and credits</h2>
  <p>On the hosted service, reply ideas, searches, map, Instagram and job searches, website checks and looking for posts to answer on our own provider accounts use credits. The monthly plan costs {dollars(PLAN_CENTS)} a month and gives you {planCredits} credits for each month you pay for. You pay for a credit pack once.</p>
  <p>You can turn on automatic top-up in <a href="/settings/billing">Plan and credits</a>. You then let us charge the card you saved at Stripe for the pack you picked each time your credits fall below the number you set, and at most as many times a calendar month as you set. It costs what that pack costs when you buy it yourself. It stops when you turn it off, when your card is refused, when we refund a payment for credits, when you buy a lifetime plan and when you delete your account.</p>
  <p>Each month starts at {planCredits} plan credits: the ones you did not use the month before expire. Credits from a pack never expire. Your plan credits are used before them.</p>
  <p>While your workspace has no credits, its searches on paid search services wait. Without a paid plan too, all of its searches wait.</p>
  <p>The monthly plan renews each month until you cancel it, which you can do at any time in <a href="/settings/billing">Plan and credits</a>. It then lasts until the end of the month you paid for. When you delete your account, the plan ends at once and the credits you have left are gone.</p>
  <p>When we refund a payment in full, what it bought ends: what is left of its credits, or the lifetime plan.</p>
  <p>Stripe takes your payments, on its own pages. We never see your card.</p>

  <h2>6. Lifetime plans</h2>
  <p>A lifetime plan costs {dollars(LIFETIME_CENTS)}, paid once. There are {LIFETIME_PLACES.toLocaleString('en')} places. Your searches and their AI run on the provider keys you save, so they use no credits, and the credits you have left are not used on it. If you have the monthly plan, it ends at once when you buy a lifetime plan.</p>
  <p>A lifetime plan gives you hosted ClientSearch for as long as {legal.name} operates it. If {legal.name} closes, lifetime plans are no longer honored, and from then on ClientSearch is offered only as software you host yourself.</p>

  <h2>7. Self-hosting</h2>
  <p>The ClientSearch source code is available under the PolyForm Shield License 1.0.0. When you run your own copy, you are its operator and the controller of the data in it, and these terms do not cover it.</p>

  <h2>8. Changes</h2>
  <p>When we change these terms, their version changes, and you see and accept the new version before you go on using ClientSearch. If you do not accept, you can delete your account.</p>

  <h2>9. Law</h2>
  <p>These terms are governed by the laws of Brazil. Questions go to <a href="mailto:{legal.privacyEmail}">{legal.privacyEmail}</a>.</p>
</LegalPage>
