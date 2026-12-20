import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ANPD_NOTICE_BUSINESS_DAYS, businessDaysAfter, deadlinesFor, FULL_REPORT_BUSINESS_DAYS, fromBrasilia, incidentForm, toBrasilia } from './incidents.js';

describe('businessDaysAfter', () => {
  it('counts weekdays after the day it became known in Brasília, skipping weekends', () => {
    // Monday 10:00 in Brasília.
    expect(businessDaysAfter(new Date('2026-12-14T13:00:00Z'), 3)).toBe('2026-12-17');
    // Thursday: Friday, then Monday and Tuesday.
    expect(businessDaysAfter(new Date('2026-12-17T13:00:00Z'), 3)).toBe('2026-12-22');
    // Saturday and Sunday count from Monday.
    expect(businessDaysAfter(new Date('2026-12-19T13:00:00Z'), 1)).toBe('2026-12-21');
    expect(businessDaysAfter(new Date('2026-12-20T13:00:00Z'), 1)).toBe('2026-12-21');
    // 01:00 UTC on a Saturday is still Friday in Brasília.
    expect(businessDaysAfter(new Date('2026-12-19T01:00:00Z'), 1)).toBe('2026-12-21');
    expect(businessDaysAfter(new Date('2026-12-19T03:00:00Z'), 1)).toBe('2026-12-21');
    expect(businessDaysAfter(new Date('2026-12-18T02:59:59Z'), 1)).toBe('2026-12-18');
    expect(businessDaysAfter(new Date('2026-12-14T13:00:00Z'), 20)).toBe('2027-01-11');
    expect(businessDaysAfter(new Date('2026-12-14T13:00:00Z'), 0)).toBe('2026-12-14');
  });

  it('always lands on a weekday, with exactly that many weekdays after the start day', async () => {
    await fc.assert(
      fc.asyncProperty(fc.date({ min: new Date('2000-01-01'), max: new Date('2100-01-01'), noInvalidDate: true }), fc.integer({ min: 1, max: 40 }), async (from, days) => {
        const due = new Date(`${businessDaysAfter(from, days)}T00:00:00Z`);
        expect([0, 6]).not.toContain(due.getUTCDay());
        const start = new Date(`${toBrasilia(from).slice(0, 10)}T00:00:00Z`);
        let weekdays = 0;
        for (let day = start.getTime() + 86_400_000; day <= due.getTime(); day += 86_400_000) if (![0, 6].includes(new Date(day).getUTCDay())) weekdays += 1;
        expect(weekdays).toBe(days);
      })
    );
  });

  it('gives the notice and the full report their own deadlines', () => {
    expect([ANPD_NOTICE_BUSINESS_DAYS, FULL_REPORT_BUSINESS_DAYS]).toEqual([3, 20]);
    const discoveredAt = new Date('2026-12-14T13:00:00Z');
    expect(deadlinesFor({ discoveredAt, reportedToAnpdAt: null })).toEqual({ anpdNoticeBy: '2026-12-17', fullReportBy: null });
    // The full report is due 20 business days after the notice was sent, not after the discovery.
    expect(deadlinesFor({ discoveredAt, reportedToAnpdAt: new Date('2026-12-16T13:00:00Z') })).toEqual({ anpdNoticeBy: '2026-12-17', fullReportBy: '2027-01-13' });
  });
});

describe('Brasília times', () => {
  it('reads and writes datetime-local values as UTC-3', () => {
    expect(fromBrasilia('2026-12-19T21:30')).toEqual(new Date('2026-12-20T00:30:00Z'));
    expect(toBrasilia(new Date('2026-12-20T00:30:59Z'))).toBe('2026-12-19T21:30');
  });

  it('refuses a value that is not a real minute', () => {
    for (const value of ['', '2026-12-19', '2026-12-19 21:30', '2026-12-19T21:30:00-03', 'Dec 19 2026 21:30', ' 2026-12-19T21:30', '2026-12-19T21:3', '+002026-12-19T21:30', '2026-02-30T10:00', '2026-13-01T10:00', '2026-12-19T24:00', '2026-12-19T21:30:00', 'x2026-12-19T21:30', '2026-12-19T21:30x']) {
      expect(fromBrasilia(value)).toBeUndefined();
    }
  });

  it('round-trips every minute', async () => {
    await fc.assert(
      fc.asyncProperty(fc.date({ min: new Date('1990-01-01'), max: new Date('2100-01-01'), noInvalidDate: true }), async time => {
        const minute = new Date(Math.floor(time.getTime() / 60_000) * 60_000);
        expect(fromBrasilia(toBrasilia(minute))).toEqual(minute);
      })
    );
  });
});

describe('incidentForm', () => {
  const now = new Date('2026-12-19T15:00:00Z');
  const valid = {
    summary: 'A backup was readable by a misconfigured bucket',
    occurredAt: '',
    discoveredAt: '2026-12-19T11:00',
    dataAffected: 'Account emails',
    peopleAffected: '',
    risks: 'Phishing',
    measures: 'Bucket closed and keys rotated',
    decision: 'undecided',
    decisionReason: '',
    delayReason: '',
    reportedToAnpdAt: '',
    usersNotifiedAt: ''
  };
  const parse = (changes: Partial<typeof valid>) => incidentForm(now).safeParse({ ...valid, ...changes });
  const errors = (changes: Partial<typeof valid>) => {
    const result = parse(changes);
    return result.success ? {} : Object.fromEntries(result.error.issues.map(issue => [String(issue.path[0]), issue.message]));
  };

  it('reads blanks as unknown and trims text', () => {
    expect(parse({ summary: '  Leak  ', decisionReason: '   ', delayReason: ' ' })).toEqual({
      success: true,
      data: { ...valid, summary: 'Leak', discoveredAt: new Date('2026-12-19T14:00:00Z'), occurredAt: undefined, peopleAffected: undefined, decisionReason: undefined, delayReason: undefined, reportedToAnpdAt: undefined, usersNotifiedAt: undefined }
    });
  });

  it('reads every optional field when given', () => {
    const result = parse({ occurredAt: '2026-12-18T09:00', peopleAffected: '120', decision: 'report', decisionReason: 'Emails at risk', delayReason: 'Found on a weekend', reportedToAnpdAt: '2026-12-19T11:30', usersNotifiedAt: '2026-12-19T11:45' });
    expect(result.data).toMatchObject({ occurredAt: new Date('2026-12-18T12:00:00Z'), peopleAffected: 120, decision: 'report', decisionReason: 'Emails at risk', delayReason: 'Found on a weekend', reportedToAnpdAt: new Date('2026-12-19T14:30:00Z'), usersNotifiedAt: new Date('2026-12-19T14:45:00Z') });
  });

  it('names each missing or bad field', () => {
    expect(errors({ summary: ' ', dataAffected: '', risks: '', measures: '', discoveredAt: 'soon', decision: 'maybe', peopleAffected: '-1' })).toEqual({
      summary: 'Describe what happened',
      dataAffected: 'Describe the personal data affected',
      risks: 'Describe the risks to the people affected',
      measures: 'Describe the measures taken',
      discoveredAt: 'Enter a date and time',
      decision: 'Choose whether to report it',
      peopleAffected: 'Enter 0 or more'
    });
    for (const typed of ['1.5', '0x10', '1e3', '0b11', 'Infinity']) expect(errors({ peopleAffected: typed })).toEqual({ peopleAffected: 'Enter a whole number' });
    expect(errors({ peopleAffected: '2000000001' })).toEqual({ peopleAffected: 'Enter a smaller number' });
    expect(errors({ peopleAffected: '2000000000' })).toEqual({});
    expect(errors({ summary: 'x'.repeat(4001), decisionReason: 'x'.repeat(4001), delayReason: 'x'.repeat(4001) })).toEqual({ summary: 'Use at most 4,000 characters', decisionReason: 'Use at most 4,000 characters', delayReason: 'Use at most 4,000 characters' });
    expect(errors({ summary: 'x'.repeat(4000) })).toEqual({});
    expect(errors({ usersNotifiedAt: 'today' })).toEqual({ usersNotifiedAt: 'Enter a date and time' });
  });

  it('refuses a discovery in the future and a start after the discovery', () => {
    expect(errors({ discoveredAt: '2026-12-19T12:01' })).toEqual({ discoveredAt: 'Use a time that has passed' });
    expect(errors({ discoveredAt: '2026-12-19T12:00' })).toEqual({});
    expect(errors({ occurredAt: '2026-12-19T11:01' })).toEqual({ occurredAt: 'Use a time before it was discovered' });
    expect(errors({ occurredAt: '2026-12-19T11:00' })).toEqual({});
  });

  it('needs a reason for a decision, and a decision to report before a notice is recorded', () => {
    expect(errors({ decision: 'no_report' })).toEqual({ decisionReason: 'Give the reason for the decision' });
    expect(errors({ decision: 'report' })).toEqual({ decisionReason: 'Give the reason for the decision' });
    expect(errors({ decision: 'no_report', decisionReason: 'No personal data was readable' })).toEqual({});
    expect(errors({ reportedToAnpdAt: '2026-12-19T11:30' })).toEqual({ reportedToAnpdAt: 'Choose to report it before recording the notice' });
    expect(errors({ decision: 'no_report', decisionReason: 'Low risk', reportedToAnpdAt: '2026-12-19T11:30' })).toEqual({ reportedToAnpdAt: 'Choose to report it before recording the notice' });
  });

  it('needs the notice and the message to users to fall between the discovery and now', () => {
    const reported = { decision: 'report', decisionReason: 'Emails at risk' };
    expect(errors({ ...reported, reportedToAnpdAt: '2026-12-19T10:59', usersNotifiedAt: '2026-12-19T10:59' })).toEqual({ reportedToAnpdAt: 'Use a time after it was discovered', usersNotifiedAt: 'Use a time after it was discovered' });
    expect(errors({ ...reported, reportedToAnpdAt: '2026-12-19T12:01', usersNotifiedAt: '2026-12-19T12:01' })).toEqual({ reportedToAnpdAt: 'Use a time that has passed', usersNotifiedAt: 'Use a time that has passed' });
    expect(errors({ ...reported, reportedToAnpdAt: '2026-12-19T11:00', usersNotifiedAt: '2026-12-19T12:00' })).toEqual({});
  });
});
