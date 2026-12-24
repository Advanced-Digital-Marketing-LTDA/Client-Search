<script lang="ts">
  import LegalPage from '#lib/components/LegalPage.svelte';
  import PrivacyEmail from '#lib/components/PrivacyEmail.svelte';
  let { data } = $props();
  const legal = $derived(data.legal);
</script>

<LegalPage title="Privacy Policy" lang="en" version={data.version} versionLabel="Version" other={{ href: '/pt/privacidade', label: 'Em português', lang: 'pt-BR' }}>
  <p>This policy explains what personal data ClientSearch processes, why, for how long, and how you use your rights under Brazil’s General Data Protection Law (LGPD, Law 13.709/2018).</p>

  <h2>Who is responsible</h2>
  <p>{legal.name} ({legal.id}), {legal.address}, runs ClientSearch and is the controller of your personal data.</p>
  <p>Our data protection officer (encarregado) is {legal.dpoName}. Write to <PrivacyEmail address={data.privacyEmail} text={legal.privacyEmail} /> about anything in this policy.</p>

  <h2>What we process, why and for how long</h2>
  <div class="table">
    <table>
      <thead><tr><th scope="col">Data</th><th scope="col">Why</th><th scope="col">Legal basis</th><th scope="col">Kept</th></tr></thead>
      <tbody>
        <tr><td>Your email address, a hash of your password (Argon2id; we never store the password itself), whether you confirmed your email, and which version of these terms you accepted and when</td><td>To give you an account and sign you in</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete your account</td></tr>
        <tr><td>Two-factor sign-in: your authenticator-app secret (encrypted), your passkeys’ public keys and the names you give them, and hashes of your recovery codes</td><td>To protect your account</td><td>Performance of a contract (art. 7, V)</td><td>Until you remove them or delete your account</td></tr>
        <tr><td>Provider keys you save, on the lifetime plan or a self-hosted server: the keys for search and AI services such as Perplexity or Anthropic, stored encrypted, and when you saved each</td><td>To run your searches and AI on your own provider accounts</td><td>Performance of a contract (art. 7, V)</td><td>Until you remove them or delete your account</td></tr>
        <tr><td>Your business profile: your industry, services, rates, where you work and links to past work</td><td>To draft your search phrases, score what your searches find and write reply ideas</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete the profile or your account</td></tr>
        <tr><td>Your saved searches: their names, what you offer, the phrases of people looking to hire, the phrases to leave out, the search services and sites they use, how far back their first run looks, how often they run, which of their finds you marked relevant or not, and the titles and summaries of the finds you marked in a preview</td><td>To run your searches and score what they find</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete the search or your account; a mark on a find in your list also goes when that find is deleted</td></tr>
        <tr><td>Your work on finds: which you opened, contacted, won, lost, hid or saved and when you saved them, your notes, the value you won, and, for those you mark done, what you did, when, for which client, and the link to your own comment, bid or post when you give it</td><td>To show you your finds, where each stands and what you did about it</td><td>Performance of a contract (art. 7, V)</td><td>With the find: until 90 days after ClientSearch first found it, or, for a find you saved or marked done, until it is neither saved nor marked done if that is later, and you can undo that mark until it is in a final report of a client you still have; or until you delete your account</td></tr>
        <tr><td>Your email alerts: how often each search emails its finds, the hour, day and time zone you picked, when you turned them on or paused them, and which finds each email held and when it was sent</td><td>To email you new finds when you ask for it, each once</td><td>Performance of a contract (art. 7, V)</td><td>The settings until you turn the emails off or delete the search or your account; the record of an email until none of its finds are left</td></tr>
        <tr><td>Your notifications: for each phone or computer you turn them on for, its kind of browser and system, the address and keys its push service gave it, when you turned them on and when one last failed; since when each search notifies you; and which finds each notification held and when it was sent</td><td>To notify your devices of new finds when you ask for it</td><td>Performance of a contract (art. 7, V)</td><td>A device until you turn it off or its session ends; a search’s setting until you turn it off or delete the search or your account; the record of a notification until none of its finds are left</td></tr>
        <tr><td>Your Telegram chat, when you connect one: its number, when you connected it, when a message last failed or the chat stopped taking them, a hash of the link that connects it, and which finds each message held and when it was sent</td><td>To send new finds to your Telegram when you ask for it, each once</td><td>Performance of a contract (art. 7, V)</td><td>The chat until you disconnect it or delete your account; the link until you use it, or a day after it expires; the record of a message until none of its finds are left</td></tr>
        <tr><td>Your clients: the name you give each, which searches are for it, how many sales tasks a day you want, the hour and time zone you want them at, whether they notify and email you, and for each day, how many tasks you wanted, which finds were picked and which finds each message held and when it was sent</td><td>To pick your sales tasks for each client and tell you of them, once a day</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete the client or your account; the record of a day at least 90 days, and until none of its finds are left</td></tr>
        <tr><td>Your clients’ monthly reports: which months are final, when each became so, how many ordinary interactions you wanted before each sales reply in your communities then, and the link that shares a report, when you make one. A report shows what you marked done for the client that month, to sell and otherwise, and how much of each you did in each community. Anyone you give its link to can read it</td><td>To show you what you did for each client, and to share it when you ask for it</td><td>Performance of a contract (art. 7, V)</td><td>The link until you turn it off; the report until you delete the client or your account</td></tr>
        <tr><td>Your communities: the subreddits, groups and social sites your finds come from, when each was added, how many ordinary interactions you want before each sales reply there, what you can talk about there and when you last looked for posts, and since when stealth mode is on</td><td>To help you take part in a community before you sell in it</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete your account</td></tr>
        <tr><td>Your work on the ordinary posts of your communities: which you took off your list, and, for those you mark done, what you did, when, for which client, and the link to your own comment when you give it</td><td>To show you which posts to answer, count what you did in each community and list it in your clients’ reports</td><td>Performance of a contract (art. 7, V)</td><td>With the post: until 90 days after ClientSearch found it, or, for one you marked done, until you undo that if that is later, which you can until it is in a final report of a client you still have; or until you delete your account</td></tr>
        <tr><td>When your workspace had its free preview of a search</td><td>To give each workspace one</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete your account</td></tr>
        <tr><td>Credits and usage: each credit added to or taken from your workspace, and for each day, search service and saved search, the searches sent, the X posts read and the credits used</td><td>To charge for your searches, the posts you look for in your communities and your reply ideas, and show you what they used</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete your account, and what each saved search used, until you delete that search if that is sooner</td></tr>
        <tr><td>Your plan and purchases, on the hosted service: the ids Stripe gave you and your monthly plan, how the plan stands and when it renews or ends, each checkout you opened, with what it was for, its id at Stripe, when you opened it and how it ended, how you set automatic top-up, and each pack it bought, when and how that ended</td><td>To sell you plans and credit packs</td><td>Performance of a contract (art. 7, V)</td><td>Until you delete your account; the ids it takes to end your billing at Stripe, 30 days after that is done</td></tr>
        <tr><td>Sessions: a record of each device you are signed in on</td><td>To keep you signed in</td><td>Performance of a contract (art. 7, V)</td><td>Until you sign out or the session expires, at most 30 days after your last visit</td></tr>
        <tr><td>Sign-in, email confirmation and password reset links: your email address and a hash of the link</td><td>To send you the link you asked for</td><td>Performance of a contract (art. 7, V)</td><td>Until the link expires, after 15 minutes to 24 hours</td></tr>
        <tr><td>Access log: your account, your IP address, the page you opened and the time, for each request while you are signed in</td><td>The Marco Civil da Internet (Law 12.965/2014, art. 15) requires it</td><td>Legal obligation (art. 7, II)</td><td>6 months. The log is confidential and released only by court order.</td></tr>
        <tr><td>Security log: sign-ins, failed sign-ins and changes to how you sign in, with your email address, IP address, browser and the time</td><td>To detect and investigate attacks on accounts</td><td>Legitimate interest in keeping accounts secure (art. 7, IX)</td><td>6 months</td></tr>
        <tr><td>Rate-limit counters: a one-way hash of your IP address or email address, with a count of recent requests</td><td>To slow down password guessing and email abuse</td><td>Legitimate interest in keeping accounts secure (art. 7, IX)</td><td>1 day</td></tr>
        <tr><td>Server logs: each request’s page, result and timing, your account’s id on some entries, and the details of any error</td><td>To find and fix errors and attacks</td><td>Legitimate interest in running a working service (art. 7, IX)</td><td>Until the server’s log rotation removes them</td></tr>
      </tbody>
    </table>
  </div>
  <p>We delete data once its purpose is met, as the LGPD requires (arts. 15 and 16). A daily job deletes expired sessions and links, rate-limit counters, and log entries older than 6 months.</p>

  <h2>Public posts ClientSearch finds</h2>
  <p>For each public post, job or gig a search service returns for a search, and each post on Hacker News, Mastodon or Bluesky that holds a search’s phrase, ClientSearch keeps its link, its site, its title when it has one and the date it was posted. It never keeps the post’s text, its comments or the page it links to, and never visits that page. A preview of a search shows you the same about what it finds, and keeps none of it but the titles and summaries of the finds you marked, when you save the search.</p>
  <p>When a search finds a post, an AI, Claude by Anthropic, reads its title and the excerpt the service returned, for each workspace whose search it matches, and the excerpt is then discarded. Before that, ClientSearch replaces the email addresses, phone numbers, usernames, links and names its software recognizes in them. For each workspace, ClientSearch keeps what the AI answered: what kind of post it is, a score from 0 to 100 of how likely its author is to hire for what the search offers, a short summary, and the place and budget the post gives. When someone in the workspace asks for a reply idea, the AI writes one from the find’s title, those answers other than the score, the search’s offer and your business profile, and ClientSearch keeps it with the find. The score only decides which finds the person who searched is shown; no decision about the author is made from it.</p>
  <p>When you look for posts to answer in one of your communities, the AI reads the title and excerpt of what the search service returns, with the same details replaced, and picks the posts you can answer without selling. ClientSearch keeps each one’s link, title, date and a short summary by the AI, for your workspace alone, and discards the excerpt. The AI scores no one for it.</p>
  <p>The legal basis is legitimate interest (art. 7, IX), for posts their authors made public (art. 7, §4). A find no workspace saved or marked done is deleted 90 days after ClientSearch found it, and a hash of its link is kept so the same post is not found again. A post to answer that you did not mark done is deleted 90 days after it was found, and a hash of its link is kept for the same reason.</p>

  <h2>Who processes data for us</h2>
  <ul>
    <li>{legal.hosting}: hosts the app and its database.</li>
    <li>{legal.emailProvider}: delivers the emails we send you. When you turn on email alerts, these hold the name of your search or client and its new finds: their titles, links, sites, kinds, ages, scores and summaries.</li>
    <li>Stripe, when you buy the monthly plan or credits on the hosted service: takes your payment on its own pages. It receives your email address and your workspace’s id from us, and your card from you; ClientSearch never sees the card.</li>
    <li>Google, Mozilla, Microsoft or Apple, whichever runs the push service of a browser you turn notifications on for: passes your notifications on. They hold the name of your search or client and the titles or summaries, sites and scores of its new finds, encrypted so that only your browser can read them. The service receives your browser’s address there and when each one was sent.</li>
    <li>Telegram, when you connect a chat there: delivers the messages of our bot to you. They hold the name of your search or client and its new finds: their titles, sites and scores, a summary, and links to them in ClientSearch. On a self-hosted server, this is your own bot.</li>
    <li>The search services your searches run on (Perplexity, xAI, Bright Data, DataForSEO, Google Gemini, Parallel, You.com, Brave, Tavily and Exa): receive each search’s phrases, sites and dates, and for posts to answer, the community and what you can talk about there, never your email or account. On the lifetime plan or a self-hosted server, these are your own accounts with them.</li>
    <li>Anthropic, which runs the AI: receives your business profile, without the contact details our software recognizes in it and with only whether it has links; and your searches’ offers and phrases, the titles and excerpts of the posts they find, the titles and summaries of finds you marked, for posts to answer, the community’s name and what you can talk about there, and for a find you asked a reply idea for, its title, kind, summary, place and budget, with the contact details and names our software recognizes taken out, and never your email or account. On the lifetime plan or a self-hosted server, this is your own account with it.</li>
    <li>Algolia, which runs the Hacker News search: receives each search’s phrases and dates, never your email or account. Mastodon servers and Bluesky receive nothing from your searches: ClientSearch reads their public posts and matches them itself.</li>
  </ul>
  <p>We do not sell your data or share it for advertising. We disclose it to authorities only when the law or a court order requires it.</p>

  <h2>Data sent abroad</h2>
  <p>When a provider above is outside Brazil, your data goes to that country. A transfer to a country the ANPD (Brazil’s data protection authority) has not recognized as adequate is made under the ANPD’s standard contractual clauses. Ask us for a copy and we send it within 15 days.</p>

  <h2>Cookies</h2>
  <p>ClientSearch sets one cookie, named <code>session</code>, when you sign in. It keeps you signed in, cannot be read by scripts on the page, and expires at most 30 days after your last visit. There are no analytics, advertising or tracking cookies. When you turn on notifications, your browser also keeps a small program from ClientSearch that shows them. ClientSearch does not record which outside links you open.</p>

  <h2>Your rights</h2>
  <p>Under the LGPD (art. 18) you can ask us to:</p>
  <ul>
    <li>confirm whether we process your data, and give you a copy of it;</li>
    <li>correct data that is incomplete, wrong or out of date;</li>
    <li>anonymize, block or delete data that is unnecessary or processed against the law;</li>
    <li>send your data to you or to another provider in a common format;</li>
    <li>tell you who we share it with;</li>
    <li>stop processing based on legitimate interest, when you object to it;</li>
    <li>delete your account and the data in it.</li>
  </ul>
  <p>In <a href="/settings/privacy">Privacy settings</a> you can download a copy of your data, correct your email and workspace name, and delete your account. For anything else, email <PrivacyEmail address={data.privacyEmail} text={legal.privacyEmail} /> from the address on your account. We confirm we received your request and answer in full within 15 days (art. 19).</p>
  <p>When you delete your account, the workspace you own, its finds and your sign-in records are deleted at once. ClientSearch then has Stripe cancel your monthly plan and delete you, with your card, from its customers; Stripe keeps its records of what you paid. The access and security logs keep their entries about you until they are 6 months old, because the law requires the access log and the security log protects other accounts. On the hosted service, encrypted backups hold your data for up to 30 days more, and are used only to restore the service.</p>
  <p>You can also complain to the ANPD.</p>

  <h2>Security</h2>
  <p>Passwords are hashed with Argon2id, authenticator secrets are encrypted, and every connection uses HTTPS. You can turn on two-factor sign-in with an authenticator app, a passkey or both; administrators must. If a security incident may cause you significant harm, we notify the ANPD within 3 business days of learning of it and tell you without undue delay.</p>

  <h2>Age</h2>
  <p>ClientSearch is for people 18 or older, using it for their business or work.</p>

  <h2>Changes</h2>
  <p>When we change this policy, its version changes, and you see and accept the new version before you go on using ClientSearch.</p>
</LegalPage>
