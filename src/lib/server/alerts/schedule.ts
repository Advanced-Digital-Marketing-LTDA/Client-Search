import { z } from 'zod';
import { FREQUENCIES, nextSlot } from '../runner/plan.js';
import { DAY_MS } from '../search/window.js';

/** How often a search emails its new finds: each as soon as it is scored, or a digest from every 15 minutes to once a week. */
export const EMAIL_FREQUENCIES = ['immediate', ...FREQUENCIES] as const;
export type EmailFrequency = (typeof EMAIL_FREQUENCIES)[number];

/** The days of the week, as `Date` numbers them from 0. */
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** The hours of a day as clocks show them, from 12 AM. */
export const HOURS = Array.from({ length: 24 }, (_, hour) => new Date(Date.UTC(2000, 0, 1, hour)).toLocaleTimeString('en-US', { timeStyle: 'short', timeZone: 'UTC' }));
/** The time zones a user picks from. */
export const TIME_ZONES = ['UTC', ...Intl.supportedValuesOf('timeZone')];

/** An hour of the day in a time zone. */
export interface Clock {
  hour: number;
  timeZone: string;
}

/** An hour in a time zone as people read it. */
export const hourText = ({ hour, timeZone }: Clock) => `${HOURS[hour]} (${timeZone.replaceAll('_', ' ')})`;

/** Whether a time zone goes by a name such as America/Sao_Paulo. */
export function isTimeZone(name: string): boolean {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions().timeZone !== '';
  } catch (err) {
    // Stryker disable next-line ConditionalExpression: a name that is not a time zone throws a RangeError and nothing else.
    if (!(err instanceof RangeError)) throw err;
    return false;
  }
}

/** When a search emails its new finds: a daily one at an hour, and a weekly one on a day too, in its user's time zone. */
export const emailSchedule = z.discriminatedUnion('frequency', [
  z.object({ frequency: z.enum(EMAIL_FREQUENCIES).exclude(['1d', '7d']) }),
  z.object({ frequency: z.literal('1d'), hour: z.int().min(0).max(23), timeZone: z.string().refine(isTimeZone, 'is not a time zone') }),
  z.object({ frequency: z.literal('7d'), hour: z.int().min(0).max(23), weekday: z.int().min(0).max(6), timeZone: z.string().refine(isTimeZone, 'is not a time zone') })
]);
export type EmailSchedule = z.infer<typeof emailSchedule>;

/** The time on the clocks of a zone, as if it were UTC. */
function clockTime(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)!.value);
  return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'));
}

/** The date in a time zone, such as 2026-12-23. */
export const dayAt = (at: Date, timeZone: string) => new Date(clockTime(at, timeZone)).toISOString().slice(0, 10);

/** How far the clocks of a zone are ahead of UTC. */
const offsetAt = (at: number, timeZone: string) => clockTime(new Date(at), timeZone) - at;

/** When the clocks of a zone show this time: the first time when they show it twice, and just after they skip it when they never do. */
function whenClocksShow(clock: number, { timeZone }: Pick<Clock, 'timeZone'>): Date {
  const [before, after] = [offsetAt(clock - DAY_MS, timeZone), offsetAt(clock + DAY_MS, timeZone)];
  const [first, last] = [clock - before, clock - after];
  // On a day the clocks changed earlier, only the new offset shows it.
  return new Date(offsetAt(first, timeZone) !== before && offsetAt(last, timeZone) === after ? last : first);
}

/** The first time after `now` that a search on this schedule emails what it found. An immediate one is always due. */
export function nextEmailAt(now: Date, schedule: EmailSchedule): Date {
  if (schedule.frequency === 'immediate') return now;
  if (schedule.frequency !== '1d' && schedule.frequency !== '7d') return nextSlot(now, schedule.frequency);
  const { hour, timeZone } = schedule;
  // Whole seconds, as clocks show them.
  const today = new Date(clockTime(new Date(Math.floor(now.getTime() / 1000) * 1000), timeZone));
  for (let days = 0; ; days += 1) {
    const clock = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + days, hour);
    if (schedule.frequency === '7d' && new Date(clock).getUTCDay() !== schedule.weekday) continue;
    const at = whenClocksShow(clock, schedule);
    if (at > now) return at;
  }
}
