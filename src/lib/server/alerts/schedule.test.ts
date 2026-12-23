import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FREQUENCY_MS } from '../runner/plan.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { dayAt, EMAIL_FREQUENCIES, emailSchedule, isTimeZone, nextEmailAt, WEEKDAYS, type EmailSchedule } from './schedule.js';

const at = (time: string) => new Date(time);
const daily = (hour: number, timeZone: string): EmailSchedule => ({ frequency: '1d', hour, timeZone });

describe('nextEmailAt', () => {
  it('is due at once for an immediate email, and at the next shared slot for one every few hours', () => {
    const now = at('2026-12-22T10:07:03.004Z');
    expect(nextEmailAt(now, { frequency: 'immediate' })).toEqual(now);
    expect(nextEmailAt(now, { frequency: '15m' })).toEqual(at('2026-12-22T10:15:00Z'));
    expect(nextEmailAt(now, { frequency: '12h' })).toEqual(at('2026-12-22T12:00:00Z'));
  });

  it('comes daily at the hour picked on the user’s clocks, today when it is still ahead', () => {
    expect(nextEmailAt(at('2026-12-22T10:59:59.999Z'), daily(8, 'America/Sao_Paulo'))).toEqual(at('2026-12-22T11:00:00Z'));
    expect(nextEmailAt(at('2026-12-22T11:00:00Z'), daily(8, 'America/Sao_Paulo'))).toEqual(at('2026-12-23T11:00:00Z'));
    // Already the 23rd in Kolkata, half an hour off whole hours.
    expect(nextEmailAt(at('2026-12-22T19:00:00Z'), daily(0, 'Asia/Kolkata'))).toEqual(at('2026-12-23T18:30:00Z'));
    expect(nextEmailAt(at('2026-12-31T23:30:00Z'), daily(9, 'UTC'))).toEqual(at('2027-01-01T09:00:00Z'));
  });

  it('comes weekly on the day picked, a week later once that hour has passed', () => {
    const monday: EmailSchedule = { frequency: '7d', hour: 9, weekday: 1, timeZone: 'America/New_York' };
    expect(nextEmailAt(at('2026-12-22T12:00:00Z'), monday)).toEqual(at('2026-12-28T14:00:00Z'));
    expect(nextEmailAt(at('2026-12-28T13:59:59Z'), monday)).toEqual(at('2026-12-28T14:00:00Z'));
    expect(nextEmailAt(at('2026-12-28T14:00:00Z'), monday)).toEqual(at('2027-01-04T14:00:00Z'));
  });

  it('keeps to the clocks when they change: later that day, at a skipped hour and at one shown twice', () => {
    // New York's clocks go from 2:00 to 3:00 on 14 March 2027 and from 2:00 back to 1:00 on 7 November.
    expect(nextEmailAt(at('2027-03-14T06:00:00Z'), daily(8, 'America/New_York'))).toEqual(at('2027-03-14T12:00:00Z'));
    expect(nextEmailAt(at('2027-03-14T06:00:00Z'), daily(2, 'America/New_York'))).toEqual(at('2027-03-14T07:00:00Z'));
    expect(nextEmailAt(at('2027-11-07T04:30:00Z'), daily(1, 'America/New_York'))).toEqual(at('2027-11-07T05:00:00Z'));
    expect(nextEmailAt(at('2027-11-07T05:00:00Z'), daily(1, 'America/New_York'))).toEqual(at('2027-11-08T06:00:00Z'));
    expect(nextEmailAt(at('2027-11-07T04:30:00Z'), daily(8, 'America/New_York'))).toEqual(at('2027-11-07T13:00:00Z'));
  });

  const zones = fc.constantFrom('UTC', 'America/New_York', 'America/Sao_Paulo', 'Europe/London', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Pacific/Chatham', 'Pacific/Kiritimati');
  const anySchedule = fc.constantFrom(...EMAIL_FREQUENCIES).chain((frequency): fc.Arbitrary<EmailSchedule> => {
    const hour = fc.integer({ min: 0, max: 23 });
    if (frequency === '1d') return fc.record({ frequency: fc.constant(frequency), hour, timeZone: zones });
    if (frequency === '7d') return fc.record({ frequency: fc.constant(frequency), hour, weekday: fc.integer({ min: 0, max: 6 }), timeZone: zones });
    return fc.constant({ frequency });
  });
  const anyTime = fc.date({ min: at('2026-01-01T00:00:00Z'), max: at('2036-01-01T00:00:00Z'), noInvalidDate: true });

  it('is never before now nor further off than its frequency, but for an hour the clocks may change by', async () => {
    await fc.assert(
      fc.property(anyTime, anySchedule, (now, schedule) => {
        const wait = nextEmailAt(now, schedule).getTime() - now.getTime();
        if (schedule.frequency === 'immediate') {
          expect(wait).toBe(0);
          return;
        }
        expect(wait).toBeGreaterThan(0);
        expect(wait).toBeLessThanOrEqual(FREQUENCY_MS[schedule.frequency] + HOUR_MS);
      })
    );
  });

  it('shows the hour and day picked on the user’s clocks, unless they skip that hour', async () => {
    await fc.assert(
      fc.property(anyTime, anySchedule, (now, schedule) => {
        if (!('hour' in schedule)) return;
        const next = nextEmailAt(now, schedule);
        const shown = (time: Date) => new Intl.DateTimeFormat('en-US', { timeZone: schedule.timeZone, hourCycle: 'h23', weekday: 'long', hour: 'numeric', minute: 'numeric' }).format(time);
        const day = 'weekday' in schedule ? WEEKDAYS[schedule.weekday] : '';
        const wanted = new RegExp(`^${day}.* ${String(schedule.hour).padStart(2, '0')}:00$`);
        if (wanted.test(shown(next))) return;
        // Skipped: no quarter hour near it shows the hour picked.
        for (let step = -8; step <= 8; step += 1) expect(shown(new Date(next.getTime() + (step * HOUR_MS) / 4))).not.toMatch(wanted);
      }),
      { numRuns: 300 }
    );
  });

  it('emails each day once, whatever the clocks do', async () => {
    await fc.assert(
      fc.property(anyTime, fc.integer({ min: 0, max: 23 }), zones, (start, hour, zone) => {
        let now = nextEmailAt(start, daily(hour, zone));
        for (let day = 0; day < 10; day += 1) {
          const next = nextEmailAt(now, daily(hour, zone));
          expect(Math.abs(next.getTime() - now.getTime() - DAY_MS)).toBeLessThanOrEqual(HOUR_MS);
          now = next;
        }
      })
    );
  });
});

describe('dayAt', () => {
  it('is the date the clocks of a zone show, whatever the date is in UTC', () => {
    const at = new Date('2026-12-24T02:30:00Z');
    expect([dayAt(at, 'America/Sao_Paulo'), dayAt(at, 'UTC'), dayAt(new Date('2026-12-31T12:00:00Z'), 'Pacific/Kiritimati')]).toEqual(['2026-12-23', '2026-12-24', '2027-01-01']);
  });
});

describe('emailSchedule', () => {
  it('takes an hour and zone for a daily email and a day too for a weekly one, and refuses what no clock shows', () => {
    const accepts = (value: unknown) => emailSchedule.safeParse(value).success;
    expect(emailSchedule.parse({ frequency: '3h', hour: 99 })).toEqual({ frequency: '3h' });
    expect(accepts({ frequency: '1d', hour: 0, timeZone: 'UTC' })).toBe(true);
    expect(accepts({ frequency: '7d', hour: 23, weekday: 6, timeZone: 'Asia/Kolkata' })).toBe(true);
    for (const bad of [
      { frequency: '1d' },
      { frequency: '1d', hour: 24, timeZone: 'UTC' },
      { frequency: '1d', hour: -1, timeZone: 'UTC' },
      { frequency: '1d', hour: 8, timeZone: 'Mars/Olympus' },
      { frequency: '7d', hour: 8, timeZone: 'UTC' },
      { frequency: '7d', hour: 8, weekday: 7, timeZone: 'UTC' },
      { frequency: '7d', hour: 8, weekday: 1, timeZone: '' },
      { frequency: '2h' }
    ])
      expect(accepts(bad)).toBe(false);
  });

  it('knows a time zone by its name', () => {
    expect(['UTC', 'America/Sao_Paulo', 'Asia/Calcutta'].every(isTimeZone)).toBe(true);
    expect(['', 'Nowhere', 'America/'].some(isTimeZone)).toBe(false);
  });
});
