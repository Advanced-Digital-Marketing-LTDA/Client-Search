import { describe, expect, it } from 'vitest';
import { alertLink, EMAILED_FINDS, findsMessage, type EmailedFind } from './finds.js';

const NOW = new Date('2026-12-22T12:00:00Z');
const ORIGIN = 'https://app.clientsearch.example';
const TO = 'owner@clientsearch.example';
const SEARCH = { id: 'search-1', name: 'Pools & spas', emailKey: 'key-1', client: false, first: [] };
const find = (id: number, overrides: Partial<EmailedFind> = {}): EmailedFind => ({ id: `find-${id}`, url: `https://example.com/${id}?a=1&b=2`, site: 'example.com', title: `Need pool ${id}`, publishedAt: new Date('2026-12-22T09:00:00Z'), foundAt: new Date('2026-12-22T11:58:00Z'), place: null, kind: 'request', score: 91, summary: 'Wants a pool built.', ...overrides });

describe('findsMessage', () => {
  it('shows a find with its score, kind, site, age and summary, and links to it, its post, and to pause or unsubscribe', () => {
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [find(1)], NOW);
    expect(mail).toMatchObject({ to: TO, subject: 'New find: Need pool 1', unsubscribe: 'https://app.clientsearch.example/email-alerts?token=key-1&do=stop' });
    expect(mail.text).toBe(
      `Your search “Pools & spas” has a new find.

Need pool 1
Score 91 · Request · example.com · posted 3 hours ago
Wants a pool built.
In ClientSearch: https://app.clientsearch.example/app/finds/find-1
The post: https://example.com/1?a=1&b=2

See all its finds in ClientSearch: https://app.clientsearch.example/app?search=search-1

Pause emails from this search: https://app.clientsearch.example/email-alerts?token=key-1&do=pause
Unsubscribe from all email alerts: https://app.clientsearch.example/email-alerts?token=key-1&do=stop
`
    );
    expect(mail.html).toBe(
      '<p>Your search “Pools &amp; spas” has a new find.</p>' +
        '<p><strong><a href="https://app.clientsearch.example/app/finds/find-1">Need pool 1</a></strong><br>Score 91 · Request · example.com · posted 3 hours ago<br>Wants a pool built.<br><a href="https://example.com/1?a=1&amp;b=2">Open the post</a></p>' +
        '<p><a href="https://app.clientsearch.example/app?search=search-1">See all its finds in ClientSearch</a></p>' +
        '<p><a href="https://app.clientsearch.example/email-alerts?token=key-1&amp;do=pause">Pause emails from this search</a> · <a href="https://app.clientsearch.example/email-alerts?token=key-1&amp;do=stop">Unsubscribe from all email alerts</a></p>'
    );
  });

  it('heads a post without a title with its summary, once, and gives when it was found if it has no date', () => {
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [find(1, { title: null, publishedAt: null })], NOW);
    expect(mail.subject).toBe('New find: Wants a pool built.');
    for (const body of [mail.text, mail.html]) {
      expect(body.split('Wants a pool built.')).toHaveLength(2);
      expect(body).toContain('example.com · found 2 minutes ago');
    }
  });

  it('keeps a post’s words from passing for markup or for lines of the email', () => {
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [find(1, { title: 'Pool\r\nUnsubscribe:  <b>here</b>', summary: '<img src=x>', site: '"><i>' })], NOW);
    expect(mail.subject).toBe('New find: Pool Unsubscribe: <b>here</b>');
    expect(mail.text).toContain('\nPool Unsubscribe: <b>here</b>\n');
    expect(mail.html).toContain('Pool Unsubscribe: &lt;b&gt;here&lt;/b&gt;');
    expect(mail.html).not.toMatch(/<b>|<img|<i>/);
  });

  it('keeps a search’s name and a summary on one line, so neither can pass for a link of the email', () => {
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: { ...SEARCH, name: 'Pools\nPause emails: x' } }, [find(1, { summary: 'Wants a pool.\r\n\r\nUnsubscribe: y' })], NOW);
    expect(mail.text).toContain('Your search “Pools Pause emails: x” has a new find.\n');
    expect(mail.text).toContain('\nWants a pool. Unsubscribe: y\n');
  });

  it('lists the first finds of many, and says how many more are in the inbox', () => {
    const many = (count: number) => findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, Array.from({ length: count }, (_, at) => find(at + 1)), NOW);
    const full = many(EMAILED_FINDS);
    expect(full.subject).toBe('25 new finds: Pools & spas');
    expect(full.text).toContain(`Need pool ${EMAILED_FINDS}\n`);
    expect(full.text).toContain('See all its finds in ClientSearch: ');
    const more = many(EMAILED_FINDS + 2);
    expect(more.subject).toBe('27 new finds: Pools & spas');
    expect(more.text).toMatch(/^Your search “Pools & spas” has 27 new finds\./);
    for (const body of [more.text, more.html]) {
      expect(body).toContain('See the other 2 in ClientSearch');
      expect(body.match(/Need pool \d+/g)).toEqual(Array.from({ length: EMAILED_FINDS }, (_, at) => `Need pool ${at + 1}`));
    }
  });

  it('cuts a long title short in the subject alone', () => {
    const subjectOf = (title: string) => findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [find(1, { title })], NOW).subject;
    expect(subjectOf('a'.repeat(80))).toBe(`New find: ${'a'.repeat(80)}`);
    expect(subjectOf('a'.repeat(81))).toBe(`New find: ${'a'.repeat(79)}…`);
    expect(subjectOf(`${'a'.repeat(78)} bcd`)).toBe(`New find: ${'a'.repeat(78)}…`);
  });

  it('says how far a locked find is in place of the link to its post', () => {
    const place = { platform: { key: 'tom', name: 'Tom & co' }, ratio: 9, ordinary: 2 };
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [find(1, { url: null, place }), find(2, { place })], NOW);
    expect(mail.text).toContain('app/finds/find-1\nLocked: 2 of 9 ordinary interactions done on Tom & co\n');
    expect(mail.html).toContain('Wants a pool built.<br>Locked: 2 of 9 ordinary interactions done on Tom &amp; co</p>');
    expect(mail.text.match(/The post: .*/g)).toEqual(['The post: https://example.com/2?a=1&b=2']);
    expect(mail.html.match(/Open the post/g)).toHaveLength(1);
    expect(mail.text.match(/Locked/g)).toHaveLength(1);
  });

  it('refuses an email of nothing', () => {
    expect(() => findsMessage({ to: TO, origin: ORIGIN, from: SEARCH }, [], NOW)).toThrow('needs at least one');
  });
});

describe('alertLink', () => {
  it('carries the search’s key and what it does', () => {
    expect(alertLink(ORIGIN, { emailKey: 'a b', what: 'pause' })).toBe('https://app.clientsearch.example/email-alerts?token=a+b&do=pause');
  });

  it('calls the finds of a client its sales tasks of the day, and links to them', () => {
    const CLIENT = { id: 'client-1', name: 'Acme & co', emailKey: 'key-2', client: true, first: [] };
    const mail = findsMessage({ to: TO, origin: ORIGIN, from: CLIENT }, [find(1), find(2)], NOW);
    expect(mail).toMatchObject({ subject: '2 sales tasks today: Acme & co', unsubscribe: alertLink(ORIGIN, { emailKey: 'key-2', what: 'stop' }) });
    expect(mail.text).toMatch(/^Today’s 2 sales tasks for “Acme & co”, best first\.\n/);
    expect(mail.text).toContain(`See its tasks in ClientSearch: ${ORIGIN}/app/clients/client-1\n\nStop the emails of this client’s tasks: ${alertLink(ORIGIN, { emailKey: 'key-2', what: 'pause' })}\n`);
    expect(mail.html).toContain(`<a href="${ORIGIN}/app/clients/client-1">See its tasks in ClientSearch</a>`);
    const one = findsMessage({ to: TO, origin: ORIGIN, from: CLIENT }, [find(1)], NOW);
    expect(one.subject).toBe('Sales task: Need pool 1');
    expect(one.text).toMatch(/^Today’s sales task for “Acme & co”\.\n/);
    const first = findsMessage({ to: TO, origin: ORIGIN, from: { ...CLIENT, first: [{ key: 'tom', name: 'Tom & co', left: 9 }] } }, [find(1), find(2)], NOW);
    expect(first.text).toMatch(/^Today’s 2 sales tasks for “Acme & co”, best first\.\n\nStealth mode: do 9 ordinary interactions on Tom & co before your next sales reply there\.\n\n/);
    expect(first.html).toContain('<p>Stealth mode: do 9 ordinary interactions on Tom &amp; co before your next sales reply there.</p>');
  });
});
