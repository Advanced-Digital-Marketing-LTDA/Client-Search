import { neverOpened, websiteKindOf } from './websites.js';

/** The most web addresses a user may type in at once. */
export const MOST_TYPED = 50;
/** The longest web address a user may type in, in characters. */
const LONGEST = 500;
/** The most characters they may be in all, with the ends of their lines. */
export const TYPED_LENGTH = MOST_TYPED * (LONGEST + 2);

/** A web address without what comes after a ? or #, as `businesses.homepage` holds it. */
export function homepageOf(address: string): string {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  return url.href;
}

/** Whether an address leads to a page on another site rather than to a business's own website: one such as Facebook, or a platform ClientSearch searches. */
export const leadsAway = (address: string): boolean => websiteKindOf(address) === 'page' || neverOpened(new URL(address).hostname);

/** The homepage a user typed on a line, with or without https://, or what is wrong with it. */
function typedOn(line: string): { homepage: string } | { problem: string } {
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(line) ? line : `https://${line}`);
  const isPublicName = url !== null && /^[^.]+(?:\.[^.]+)*\.[a-z][a-z\d-]+$/.test(url.hostname);
  if (!isPublicName || !/^https?:$/.test(url.protocol)) return { problem: `“${line}” is not a web address.` };
  if (url.href.length > LONGEST) return { problem: `Use web addresses of ${LONGEST} characters or fewer.` };
  if (`${url.username}${url.password}${url.port}` !== '') return { problem: `“${line}” holds more than a web address.` };
  return leadsAway(url.href) ? { problem: `“${line}” is a page on another site, not a website of its own.` } : { homepage: homepageOf(url.href) };
}

/** The homepages a user typed, one on a line, once each, or what is wrong with the first line that has something wrong. */
export function typedHomepages(text: string): { homepages: string[] } | { problem: string } {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '');
  if (lines.length === 0) return { problem: 'Type at least one web address.' };
  if (lines.length > MOST_TYPED) return { problem: `Type at most ${MOST_TYPED} web addresses at once.` };
  const read = lines.map(typedOn);
  const wrong = read.find(line => 'problem' in line);
  if (wrong) return wrong;
  return { homepages: [...new Set(read.flatMap(line => ('homepage' in line ? [line.homepage] : [])))] };
}
