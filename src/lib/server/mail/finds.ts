import { ago, KIND_NAMES } from '../../finds.js';
import type { FindType } from '../ai/find-types.js';
import type { Sender } from '../alerts/send.js';
import type { Mail } from './mailer.js';
import { escapeHtml, linkTo } from './messages.js';

/** The most finds one email lists; the rest are in the inbox. */
export const EMAILED_FINDS = 25;
/** The page the links in every email of finds lead to. */
export const EMAIL_ALERTS_PATH = '/email-alerts';
const SUBJECT_TITLE = 80;

/** A new find as an email shows it. */
export interface EmailedFind {
  id: string;
  url: string;
  site: string;
  title: string | null;
  publishedAt: Date | null;
  foundAt: Date;
  kind: FindType;
  score: number;
  summary: string;
}

/** A link in an email that pauses the emails of its search, or stops those of its client, or turns off every email alert, after a click on the page it opens. */
export function alertLink(origin: string, { emailKey, what }: { emailKey: string; what: 'pause' | 'stop' }): string {
  const url = new URL(linkTo(origin, EMAIL_ALERTS_PATH, emailKey));
  url.searchParams.set('do', what);
  return url.href;
}

/** Text on one line and without control characters, so no title, summary or name can pass for lines of the email. */
const oneLine = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim();

/** A title cut short for a subject. */
function short(title: string): string {
  const line = oneLine(title);
  return line.length > SUBJECT_TITLE ? `${line.slice(0, SUBJECT_TITLE - 1).trimEnd()}…` : line;
}

/** What a find is called: its title, or its summary when it has none. */
export const titleOf = (find: Pick<EmailedFind, 'title' | 'summary'>) => oneLine(find.title ?? find.summary);
/** The page of a find in the app. */
export const pageLink = (origin: string, find: { id: string }) => new URL(`/app/finds/${find.id}`, origin).href;
/** Where the app lists what a message tells of: a client's tasks, or the inbox with only a search's finds. */
function listUrl(origin: string, { id, client }: Pick<Sender, 'id' | 'client'>): URL {
  if (client) return new URL(encodeURIComponent(id), new URL('/app/clients/', origin));
  const inbox = new URL('/app', origin);
  inbox.searchParams.set('search', id);
  return inbox;
}
export const listLink = (origin: string, from: Pick<Sender, 'id' | 'client'>) => listUrl(origin, from).href;
/** The same place without the app's address, for a notification, which opens it in the app it came from. */
export function listPath(from: Pick<Sender, 'id' | 'client'>): string {
  const { pathname, search } = listUrl('https://app.invalid', from);
  return pathname + search;
}
const facts = (find: EmailedFind, now: Date) => [`Score ${find.score}`, KIND_NAMES[find.kind], find.site, find.publishedAt ? `posted ${ago(find.publishedAt, now)}` : `found ${ago(find.foundAt, now)}`].join(' · ');

/** What an email calls itself, says first, says of the list it links to, and calls the link that stops others like it. */
function wording({ client, name }: Pick<Sender, 'client' | 'name'>, { count, more, title }: { count: number; more: number; title: string }) {
  const one = count === 1;
  if (client) return { subject: one ? `Sales task: ${title}` : `${count} sales tasks today: ${short(name)}`, lead: one ? `Today’s sales task for “${name}”.` : `Today’s ${count} sales tasks for “${name}”, best first.`, rest: 'See its tasks in ClientSearch', pause: 'Stop the emails of this client’s tasks' };
  return {
    subject: one ? `New find: ${title}` : `${count} new finds: ${short(name)}`,
    lead: one ? `Your search “${name}” has a new find.` : `Your search “${name}” has ${count} new finds.`,
    rest: more === 0 ? 'See all its finds in ClientSearch' : `See the other ${more} in ClientSearch`,
    pause: 'Pause emails from this search'
  };
}

/** Whom an email of finds goes to, where its links lead and which search or client it comes from. */
export interface Envelope {
  to: string;
  origin: string;
  from: Sender & { emailKey: string };
}

/** The email of a search's new finds, or of a client's tasks, best first: all of them up to `EMAILED_FINDS`, then how many more are in the inbox. */
export function findsMessage({ to, origin, from }: Envelope, finds: readonly EmailedFind[], now: Date): Mail {
  const [first] = finds;
  if (!first) throw new Error('An email of new finds needs at least one');
  const listed = finds.slice(0, EMAILED_FINDS);
  const more = finds.length - listed.length;
  const list = listLink(origin, from);
  const page = (find: EmailedFind) => pageLink(origin, find);
  const { emailKey } = from;
  const [pause, stop] = [alertLink(origin, { emailKey, what: 'pause' }), alertLink(origin, { emailKey, what: 'stop' })];
  const { subject, lead, rest, pause: pauseLabel } = wording({ ...from, name: oneLine(from.name) }, { count: finds.length, more, title: short(titleOf(first)) });
  const texts = listed.map(find => [titleOf(find), facts(find, now), ...(find.title === null ? [] : [oneLine(find.summary)]), `In ClientSearch: ${page(find)}`, `The post: ${find.url}`].join('\n'));
  const items = listed.map(find => {
    const summary = find.title === null ? '' : `<br>${escapeHtml(find.summary)}`;
    return `<p><strong><a href="${escapeHtml(page(find))}">${escapeHtml(titleOf(find))}</a></strong><br>${escapeHtml(facts(find, now))}${summary}<br><a href="${escapeHtml(find.url)}">Open the post</a></p>`;
  });
  const paragraphs = [lead, ...texts, `${rest}: ${list}`, `${pauseLabel}: ${pause}\nUnsubscribe from all email alerts: ${stop}`];
  return {
    to,
    subject,
    text: paragraphs.join('\n\n') + '\n',
    html: `<p>${escapeHtml(lead)}</p>${items.join('')}<p><a href="${escapeHtml(list)}">${escapeHtml(rest)}</a></p><p><a href="${escapeHtml(pause)}">${escapeHtml(pauseLabel)}</a> · <a href="${escapeHtml(stop)}">Unsubscribe from all email alerts</a></p>`,
    unsubscribe: stop
  };
}
