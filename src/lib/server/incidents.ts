import { desc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database } from './db/client.js';
import { securityIncidents } from './db/schema.js';

/** Brasília time, UTC-3 all year since Brazil dropped daylight saving time in 2019; the ANPD counts its deadlines in it. */
const BRASILIA_OFFSET_MS = -3 * 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Business days the ANPD gives (Resolution CD/ANPD 15/2024, arts. 6 and 9): the notice is counted from the day the
 * incident became known, and the full report from the day the notice was sent.
 */
export const ANPD_NOTICE_BUSINESS_DAYS = 3;
export const FULL_REPORT_BUSINESS_DAYS = 20;

/**
 * The Brasília date, as YYYY-MM-DD, that is the given number of business days after the day of `from` in Brasília. Only
 * weekends are skipped, so a holiday makes the real deadline later, never earlier, than this date.
 */
export function businessDaysAfter(from: Date, days: number): string {
  let day = new Date(Math.floor((from.getTime() + BRASILIA_OFFSET_MS) / DAY_MS) * DAY_MS);
  for (let counted = 0; counted < days; ) {
    day = new Date(day.getTime() + DAY_MS);
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6) counted += 1;
  }
  return day.toISOString().slice(0, 10);
}

/** A time as a datetime-local field shows it, in Brasília time. */
export function toBrasilia(time: Date): string {
  return new Date(time.getTime() + BRASILIA_OFFSET_MS).toISOString().slice(0, 16);
}

/** A time typed in a datetime-local field, read as Brasília time; undefined for anything that is not a real minute. */
export function fromBrasilia(value: string): Date | undefined {
  const time = new Date(`${value}:00-03:00`);
  if (Number.isNaN(time.getTime())) return undefined;
  // Reading the time back refuses anything but YYYY-MM-DDTHH:mm, and a date the parser rolled over, such as 30 February.
  return toBrasilia(time) === value ? time : undefined;
}

const text = (label: string) => z.string().trim().min(1, `Describe ${label}`).max(4000, 'Use at most 4,000 characters');
/** An optional field: blank becomes undefined. */
const blankAsUndefined = <T extends z.ZodType<unknown, string>>(schema: T) =>
  z
    .string()
    .trim()
    .transform(value => (value === '' ? undefined : value))
    .pipe(schema.optional());
const brasiliaTime = z.string().transform((value, context) => {
  const time = fromBrasilia(value);
  if (time === undefined) {
    context.addIssue('Enter a date and time');
    return z.NEVER;
  }
  return time;
});

const AFTER_DISCOVERY = 'Use a time after it was discovered';

/** Whether an optional time is unset or no earlier than the start. */
const notBefore = (time: Date | undefined, start: Date) => time === undefined || time.getTime() >= start.getTime();

/** The incident form. Times are typed in Brasília time. */
export function incidentForm(now: Date) {
  const passed = brasiliaTime.refine(time => time.getTime() <= now.getTime(), 'Use a time that has passed');
  return z
    .object({
      summary: text('what happened'),
      occurredAt: blankAsUndefined(brasiliaTime),
      discoveredAt: passed,
      dataAffected: text('the personal data affected'),
      peopleAffected: blankAsUndefined(
        z
          .string()
          .regex(/^-?\d+$/, 'Enter a whole number')
          .pipe(z.coerce.number<string>().min(0, 'Enter 0 or more').max(2_000_000_000, 'Enter a smaller number'))
      ),
      risks: text('the risks to the people affected'),
      measures: text('the measures taken'),
      decision: z.enum(['undecided', 'report', 'no_report'], 'Choose whether to report it'),
      decisionReason: blankAsUndefined(z.string().max(4000, 'Use at most 4,000 characters')),
      delayReason: blankAsUndefined(z.string().max(4000, 'Use at most 4,000 characters')),
      reportedToAnpdAt: blankAsUndefined(passed),
      usersNotifiedAt: blankAsUndefined(passed)
    })
    .refine(value => value.occurredAt === undefined || value.occurredAt.getTime() <= value.discoveredAt.getTime(), { path: ['occurredAt'], message: 'Use a time before it was discovered' })
    .refine(value => value.decision === 'undecided' || value.decisionReason !== undefined, { path: ['decisionReason'], message: 'Give the reason for the decision' })
    .refine(value => value.reportedToAnpdAt === undefined || value.decision === 'report', { path: ['reportedToAnpdAt'], message: 'Choose to report it before recording the notice' })
    .refine(value => notBefore(value.reportedToAnpdAt, value.discoveredAt), { path: ['reportedToAnpdAt'], message: AFTER_DISCOVERY })
    .refine(value => notBefore(value.usersNotifiedAt, value.discoveredAt), { path: ['usersNotifiedAt'], message: AFTER_DISCOVERY });
}

export type IncidentValues = z.infer<ReturnType<typeof incidentForm>>;
export type Incident = typeof securityIncidents.$inferSelect;

/** The date the ANPD notice is due, and the date the full report is due once the notice was sent (null before then). */
export function deadlinesFor({ discoveredAt, reportedToAnpdAt }: Pick<Incident, 'discoveredAt' | 'reportedToAnpdAt'>) {
  return {
    anpdNoticeBy: businessDaysAfter(discoveredAt, ANPD_NOTICE_BUSINESS_DAYS),
    fullReportBy: reportedToAnpdAt === null ? null : businessDaysAfter(reportedToAnpdAt, FULL_REPORT_BUSINESS_DAYS)
  };
}

/** The columns the form sets, with an absent optional field stored as null. */
function columns(values: IncidentValues) {
  return {
    summary: values.summary,
    occurredAt: values.occurredAt ?? null,
    discoveredAt: values.discoveredAt,
    dataAffected: values.dataAffected,
    peopleAffected: values.peopleAffected ?? null,
    risks: values.risks,
    measures: values.measures,
    decision: values.decision,
    decisionReason: values.decisionReason ?? null,
    delayReason: values.delayReason ?? null,
    reportedToAnpdAt: values.reportedToAnpdAt ?? null,
    usersNotifiedAt: values.usersNotifiedAt ?? null
  };
}

export async function recordIncident(db: Database, logger: Logger, values: IncidentValues, recordedBy: string): Promise<Incident> {
  const [incident] = await db.insert(securityIncidents).values({ ...columns(values), recordedBy }).returning();
  logger.warn({ incidentId: incident!.id, recordedBy, decision: incident!.decision, discoveredAt: incident!.discoveredAt }, 'Security incident recorded');
  return incident!;
}

/** Updates an incident; undefined when there is none with that id. */
export async function updateIncident(db: Database, logger: Logger, id: string, values: IncidentValues, now: Date): Promise<Incident | undefined> {
  const [incident] = await db
    .update(securityIncidents)
    .set({ ...columns(values), updatedAt: now })
    .where(eq(securityIncidents.id, id))
    .returning();
  if (incident) logger.info({ incidentId: id, decision: incident.decision, reported: incident.reportedToAnpdAt !== null }, 'Security incident updated');
  else logger.warn({ incidentId: id }, 'Security incident to update not found');
  return incident;
}

export async function listIncidents(db: Database, logger: Logger): Promise<Incident[]> {
  const incidents = await db.select().from(securityIncidents).orderBy(desc(securityIncidents.discoveredAt), desc(securityIncidents.createdAt));
  logger.debug({ count: incidents.length }, 'Security incidents listed');
  return incidents;
}

export async function findIncident(db: Database, logger: Logger, id: string): Promise<Incident | undefined> {
  const [incident] = await db.select().from(securityIncidents).where(eq(securityIncidents.id, id));
  logger.debug({ incidentId: id, found: incident !== undefined }, 'Security incident looked up');
  return incident;
}

/** How the form shows an incident: times in Brasília, blanks for what is not known yet. */
export function formValues(incident: Incident): Record<string, string> {
  const time = (value: Date | null) => (value === null ? '' : toBrasilia(value));
  return {
    summary: incident.summary,
    occurredAt: time(incident.occurredAt),
    discoveredAt: toBrasilia(incident.discoveredAt),
    dataAffected: incident.dataAffected,
    peopleAffected: incident.peopleAffected === null ? '' : String(incident.peopleAffected),
    risks: incident.risks,
    measures: incident.measures,
    decision: incident.decision,
    decisionReason: incident.decisionReason ?? '',
    delayReason: incident.delayReason ?? '',
    reportedToAnpdAt: time(incident.reportedToAnpdAt),
    usersNotifiedAt: time(incident.usersNotifiedAt)
  };
}
