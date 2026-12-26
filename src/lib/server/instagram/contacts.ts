import { EMAIL, isPhone, PHONE } from '../ai/strip.js';

/** The fewest and most digits of a phone number with its area code, and with its country's or without. */
const WITH_AREA_CODE = { fewest: 10, most: 13 };
/** A Brazilian tax number, which has as many digits as a phone number: set out as one, or after its name. */
const TAX_NUMBER = /^\d{3}\.\d{3}\.\d{3}-\d{2}$/;
const TAX_NUMBER_BEFORE = /\bCPF\W*$/i;

/** Whether digits set out like a phone number have as many as one with its area code. */
function isWhole([number]: RegExpExecArray): boolean {
  const digits = number.replace(/\D/g, '').length;
  return digits >= WITH_AREA_CODE.fewest && digits <= WITH_AREA_CODE.most;
}

/** Whether digits set out like a phone number are a date, a price or a tax number. */
const isOther = ({ 0: number, groups, input, index }: RegExpExecArray) => [groups?.known !== undefined, TAX_NUMBER.test(number), TAX_NUMBER_BEFORE.test(input.slice(0, index))].includes(true);

/** A username, whose digits are no phone number. */
const MENTION = /@[\w.]+/g;

/** The first phone number a text shows with its area code, as it is written there, or null. */
export function phoneIn(shown: string): string | null {
  const text = shown.replace(MENTION, '@');
  const candidates = [...text.matchAll(PHONE)].filter(isWhole).filter(match => !isOther(match));
  return candidates.find(({ 0: number, index }) => isPhone(number, text.slice(0, index)))?.[0] ?? null;
}

/** The first email address a text shows, or null. */
export const emailIn = (text: string): string | null => text.match(EMAIL)?.[0].split('/')[0] ?? null;
