import { ago, KIND_NAMES } from '../../finds.js';
import type { FindType } from '../ai/find-types.js';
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

/** A link in an email that pauses its search's emails or turns off every email alert, after a click on the page it opens. */
export function alertLink(origin: string, key: string, what: 'pause' | 'stop'): string {
  const url = new URL(linkTo(origin, EMAIL_ALERTS_PATH, key));
  url.searchParams.set('do', what);
  return url.href;
}

/** Text on one line, so no title, summary or name can pass for lines of the email. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A title cut short for a subject. */
function short(title: string): string {
  const line = oneLine(title);
  return line.length > SUBJECT_TITLE ? `${line.slice(0, SUBJECT_TITLE - 1).trimEnd()}…` : line;
}

/** What a find is called: its title, or its summary when it has none. */
export const titleOf = (find: Pick<EmailedFind, 'title' | 'summary'>) => oneLine(find.title ?? find.summary);
/** The page of a find in the app. */
export const pageLink = (origin: string, find: { id: string }) => new URL(`/app/finds/${find.id}`, origin).href;
/** The inbox with only a search's finds. */
export function inboxLink(origin: string, search: { id: string }): string {
  const url = new URL('/app', origin);
  url.searchParams.set('search', search.id);
  return url.href;
}
const facts = (find: EmailedFind, now: Date) => [`Score ${find.score}`, KIND_NAMES[find.kind], find.site, find.publishedAt ? `posted ${ago(find.publishedAt, now)}` : `found ${ago(find.foundAt, now)}`].join(' · ');

/** The email of a search's new finds, best first: all of them up to `EMAILED_FINDS`, then how many more are in the inbox. */
export function findsMessage(to: string, origin: string, search: { id: string; name: string; emailKey: string }, finds: readonly EmailedFind[], now: Date): Mail {
  const name = oneLine(search.name);
  const [first, ...others] = finds;
  if (!first) throw new Error('An email of new finds needs at least one');
  const listed = finds.slice(0, EMAILED_FINDS);
  const more = finds.length - listed.length;
  const inbox = inboxLink(origin, search);
  const page = (find: EmailedFind) => pageLink(origin, find);
  const [pause, stop] = [alertLink(origin, search.emailKey, 'pause'), alertLink(origin, search.emailKey, 'stop')];
  const lead = others.length === 0 ? `Your search “${name}” has a new find.` : `Your search “${name}” has ${finds.length} new finds.`;
  const rest = more === 0 ? 'See all its finds in ClientSearch' : `See the other ${more} in ClientSearch`;
  const texts = listed.map(find => [titleOf(find), facts(find, now), ...(find.title === null ? [] : [oneLine(find.summary)]), `In ClientSearch: ${page(find)}`, `The post: ${find.url}`].join('\n'));
  const items = listed.map(find => {
    const summary = find.title === null ? '' : `<br>${escapeHtml(find.summary)}`;
    return `<p><strong><a href="${escapeHtml(page(find))}">${escapeHtml(titleOf(find))}</a></strong><br>${escapeHtml(facts(find, now))}${summary}<br><a href="${escapeHtml(find.url)}">Open the post</a></p>`;
  });
  const paragraphs = [lead, ...texts, `${rest}: ${inbox}`, `Pause emails from this search: ${pause}\nUnsubscribe from all email alerts: ${stop}`];
  return {
    to,
    subject: others.length === 0 ? `New find: ${short(titleOf(first))}` : `${finds.length} new finds: ${short(name)}`,
    text: paragraphs.join('\n\n') + '\n',
    html: `<p>${escapeHtml(lead)}</p>${items.join('')}<p><a href="${escapeHtml(inbox)}">${escapeHtml(rest)}</a></p><p><a href="${escapeHtml(pause)}">Pause emails from this search</a> · <a href="${escapeHtml(stop)}">Unsubscribe from all email alerts</a></p>`,
    unsubscribe: stop
  };
}
