import nlp from 'compromise/three';

declare const contactFree: unique symbol;
declare const nameless: unique symbol;
/** Text with contact details taken out: what a user wrote of their own business, as a call to Claude takes it. */
export type ContactFree = string & { readonly [contactFree]: true };
/** Text with contact details and the names of people taken out: the only text by others that a call to Claude takes. */
export type Stripped = ContactFree & { readonly [nameless]: true };

// Only what is written as contact details is taken out, so prices, dates and places are still there to be read.
const INVISIBLE = /\p{Cf}/gu;
const PROFILE_HOSTS = 'instagram|facebook|fb|linkedin|tiktok|threads|twitter|x|github|reddit|telegram|t|wa|discord|linktr|calendly';
const LINK = new RegExp(String.raw`\b(?:https?:\/\/|www\.)\S+|\b(?:${PROFILE_HOSTS})\.(?:com|net|me|gg|ee)\/\S+`, 'gi');
/** Taken out before links, or the host of an address such as joe@www.com would go as one and leave the name before it. */
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,5}(?:\/\S*)?/gu;
/** A word in brackets, as in "ana (at) studio [dot] com". */
const bracketed = (word: string) => String.raw`\s?[([{]\s?${word}\s?[)\]}]\s?`;
const SPELLED_EMAIL = new RegExp(String.raw`[\w.%+-]{1,64}(?:${bracketed('at')}[\w-]{1,63}(?:(?:\.|${bracketed('dot')}|\sdot\s)[\w-]{2,63}){1,4}|\sat\s[\w-]{1,63}(?:\sdot\s[\w-]{2,63}){1,4})`, 'gi');
const HANDLE = /(?<![\p{L}\p{N}])(?:@[\p{L}\p{N}_](?:[\p{L}\p{N}_.-]{0,62}[\p{L}\p{N}_])?|\/?u\/[\w-]{2,30})/giu;
const NAMED_HANDLE = /\b(instagram|insta|ig|telegram|tg|whatsapp|snapchat|snap|discord|skype|signal)(\s?[:=]\s?)(?!\[)\S{2,64}/gi;

const DATE = String.raw`(?:(?:19|20)\d{2}[-/. ]\d{1,2}[-/. ]\d{1,2}|\d{1,2}[-/. ]\d{1,2}[-/. ](?:19|20)\d{2})`;
const CURRENCY = String.raw`(?:[$€£¥₹]|\b(?:USD|EUR|GBP|BRL|CAD|AUD)\b)`;
const THOUSANDS = String.raw`\d{1,3}(?:\.\d{3})+`;
/** A price, or a range of them, with dots between its thousands, such as R$ 2.500-10.000. */
const DOTTED_PRICE = String.raw`(?:(?<=${CURRENCY}\s?)PRICE|PRICE(?=\s?${CURRENCY}))`.replaceAll('PRICE', () => String.raw`${THOUSANDS}(?:\s?[-–]\s?${THOUSANDS})?(?![.-]?\d)`);
/** Digits set out like a phone number. A date or a price is matched first, as `known`, so a number right after it is still read whole. */
const PHONE = new RegExp(
  [
    `(?<known>${DATE}|${DOTTED_PRICE})`,
    String.raw`\+\d(?:[\s().-]{0,3}\d){7,14}`,
    String.raw`\d{2}(?:[\s.-]\d{2}){4}`,
    // A Brazilian mobile number with its first 9 set apart, such as (19) 9 9876-5432.
    String.raw`\(?\d{2}\)?\s?9\s\d{4}[\s.-]?\d{4}`,
    String.raw`\(?\d{2,5}\)?[\s.-]{0,2}\d{3,5}[\s.-]\d{4}`,
    String.raw`0\d{3,4}[\s.-]\d{5,6}`,
    String.raw`\d{2,5}(?:[\s.-]\d{2,5}){2,4}`,
    String.raw`\d{3,5}[\s.-]\d{4}`,
    String.raw`\d{8,15}`
  ]
    .map(form => `(?:${form})`)
    .join('|')
    .replace(/^(.*)$/, String.raw`(?<!\d)(?:$1)(?!\d)`),
  'g'
);
const CURRENCY_BEFORE = new RegExp(String.raw`${CURRENCY}\s?$`);
const YEAR = /^(?:19|20)\d{2}$/;

/** Whether digits that are set out like a phone number are one, rather than prices or years. */
function isPhone(match: string, before: string): boolean {
  if (match.startsWith('+')) return true;
  const groups = match.match(/\d+/g)!;
  if (groups.length === 1) return !CURRENCY_BEFORE.test(before) && (match.length >= 10 || Number(match) % 1000 !== 0);
  // An area code, an exchange and a line, whatever stands before them.
  if (['', ...groups.map(group => group.length)].join(' ').endsWith(' 3 3 4')) return true;
  return !groups.every(group => Number(group) % 50 === 0 && !group.startsWith('0')) && !groups.every(group => YEAR.test(group));
}

/** The fewest and most digits of a phone number written with its area code, and with its country's or without. */
const WITH_AREA_CODE = { fewest: 10, most: 13 };

/** A Brazilian tax number, which has as many digits as a phone number: set out as one, or after its name. */
const TAX_NUMBER = /^\d{3}\.\d{3}\.\d{3}-\d{2}$/;
const TAX_NUMBER_BEFORE = /\bCPF\W*$/i;

/** The first phone number a text shows with its area code, as it is written there, or null. */
export function phoneIn(text: string): string | null {
  for (const match of text.matchAll(PHONE)) {
    const digits = match[0].replace(/\D/g, '').length;
    const isWhole = digits >= WITH_AREA_CODE.fewest && digits <= WITH_AREA_CODE.most;
    const before = text.slice(0, match.index);
    const isOther = match.groups?.known !== undefined || TAX_NUMBER.test(match[0]) || TAX_NUMBER_BEFORE.test(before);
    if (!isOther && isWhole && isPhone(match[0], before)) return match[0];
  }
  return null;
}

/** The first email address a text shows, or null. */
export const emailIn = (text: string): string | null => text.match(EMAIL)?.[0].split('/')[0] ?? null;

const CUES = "[Mm]y name is|[Nn]ame'?s|[Pp]osted by|[Ww]ritten by|[Aa]sk for|[Rr]egards|[Ss]incerely|[Cc]heers|[Mm]eu nome é|[Mm]e chamo|[Aa]tenciosamente|Mr|Mrs|Ms|Dr";
const NAME = String.raw`\p{Lu}[\p{L}'’-]+`;
/** A name of up to three words after words that introduce one. */
const CUE = new RegExp(String.raw`\b(${CUES})([.,:;!]?\s+)${NAME}(?: ${NAME}){0,2}`, 'gu');
/** The US states' codes, but for the ones that are also words, such as OK. */
const STATE_CODES = new Set('AL AK AZ AR CA CO CT DE FL GA ID IL IA KS KY LA MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));

interface Term {
  text: string;
  offset: { start: number };
}

/** Whether what reads as a name is a town: it is a place, or a US state's code follows it. A first name with more after it is one only before its region. */
function isTown(terms: readonly Term[], after: string): boolean {
  // A state's code on its own, or after one word, as in "Tyler TX".
  if (terms.length <= 2 && STATE_CODES.has(terms.at(-1)!.text)) return true;
  const last = nlp(terms.at(-1)!.text);
  if (terms.length > 1 && nlp(terms[0]!.text).has('#FirstName')) return last.has('#Region');
  const next = /^,?\s+([A-Z]{2})\b/.exec(after)?.[1];
  return (next !== undefined && STATE_CODES.has(next)) || (last.places().found as boolean);
}

/** Whether what reads as a name ends a town called Santa and a first name, such as Santa Monica. The text goes up to the end of the name. */
const isSantaTown = (terms: readonly Term[], upTo: string): boolean => terms.length <= 2 && /\bSanta \p{L}+$/u.test(upTo) && nlp(terms.at(-1)!.text).has('#FirstName');

/** Takes out the names of people the text's grammar shows. A town such as Santa Monica stays. */
function withoutNames(text: string): string {
  const people = nlp(text).people().json({ offset: true }) as { terms: Term[] }[];
  let kept = '';
  let from = 0;
  for (const { terms } of people) {
    const [first, last] = [terms[0]!, terms.at(-1)!];
    const end = last.offset.start + last.text.length;
    if (isSantaTown(terms, text.slice(0, end)) || isTown(terms, text.slice(end))) continue;
    kept += `${text.slice(from, first.offset.start)}[name]`;
    from = end;
  }
  return kept + text.slice(from);
}

/**
 * Text its own user wrote of their business, as it may go to Claude: links, email addresses, usernames, phone numbers,
 * and names after words such as "ask for", are replaced by what they were, such as `[email]`. Other names stay, since
 * a place such as Austin or a trade such as grant writing reads as one. Styled letters and digits are read as plain
 * ones first, and invisible characters dropped, so neither hides a detail.
 */
export function withoutContacts(text: string): ContactFree {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(EMAIL, '[email]')
    .replace(LINK, '[link]')
    .replace(SPELLED_EMAIL, '[email]')
    .replace(NAMED_HANDLE, '$1$2[username]')
    .replace(HANDLE, '[username]')
    .replace(PHONE, (match: string, known: string | undefined, at: number, whole: string) => (known === undefined && isPhone(match, whole.slice(Math.max(0, at - 5), at)) ? '[phone]' : match))
    .replace(CUE, '$1$2[name]') as ContactFree;
}

/** Any other text as it may go to Claude: as `withoutContacts` leaves it, with every name of a person its grammar shows taken out too. */
export function forClaude(text: string): Stripped {
  return withoutNames(withoutContacts(text)) as Stripped;
}
