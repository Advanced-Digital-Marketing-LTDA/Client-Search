import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, findUserByEmail } from '#lib/server/auth/users.js';
import { securityIncidents } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { ADMIN_EMAIL, outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions as detail, load as detailLoad } from './[id]/+page.server.js';
import { actions as list, load as listLoad } from './+page.server.js';

let app: WebApp;
let adminToken: string;
let memberToken: string;
let adminId: string;
let memberId: string;
beforeAll(async () => {
  app = await startWebApp();
  const quiet = captureLogs().logger;
  const admin = (await findUserByEmail(app.connection.db, ADMIN_EMAIL)) ?? (await createUser(app.connection.db, quiet, { email: ADMIN_EMAIL, passwordHash: null, verified: true }, new Date()));
  adminId = admin.id;
  adminToken = await tokenFor(app.connection, admin);
  const member = await createUser(app.connection.db, quiet, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  memberId = member.id;
  memberToken = await tokenFor(app.connection, member);
});
afterAll(() => app.close());

const FORM = {
  summary: 'Backup bucket was public for an hour',
  occurredAt: '2026-12-01T08:00',
  discoveredAt: '2026-12-01T09:00',
  dataAffected: 'Account emails',
  peopleAffected: '40',
  risks: 'Phishing',
  measures: 'Bucket closed',
  decision: 'report',
  decisionReason: 'Emails of many users',
  delayReason: '',
  reportedToAnpdAt: '',
  usersNotifiedAt: ''
};

type Run = (event: never) => unknown;
const event = (path: string, token: string | undefined, form?: Record<string, string>, id?: string) =>
  webEvent(app.connection, path, { token, ...(form ? { method: 'POST', form } : {}) }).then(built => Object.assign(built, { params: id === undefined ? {} : { id } }));
const run = async (action: Run | undefined, built: Promise<unknown>) => outcomeOf(async () => action!((await built) as never));

async function record(form = FORM): Promise<string> {
  const outcome = await run(list.default as Run, event('/admin/incidents', adminToken, form));
  if (!('redirect' in outcome)) throw new Error(`expected a redirect, got ${JSON.stringify(outcome)}`);
  return outcome.redirect.location.split('/').pop()!;
}

describe('the incident register', () => {
  it('records an incident for an admin, with who recorded it, and lists it with its deadlines', async () => {
    const id = await record();
    const [row] = await app.connection.db.select().from(securityIncidents).where(eq(securityIncidents.id, id));
    expect(row).toMatchObject({ summary: FORM.summary, occurredAt: new Date('2026-12-01T11:00:00Z'), discoveredAt: new Date('2026-12-01T12:00:00Z'), peopleAffected: 40, decision: 'report', delayReason: null, reportedToAnpdAt: null, recordedBy: adminId });
    const listed = await run(listLoad as Run, event('/admin/incidents', adminToken));
    expect(listed).toMatchObject({ data: { incidents: expect.arrayContaining([{ id, summary: FORM.summary, discoveredAt: '2026-12-01T09:00', decision: 'report', reported: false, anpdNoticeBy: '2026-12-04', fullReportBy: null }]) as unknown } });
  });

  it('lists whether the notice was sent, and shows an undecided incident with blanks', async () => {
    const id = await record({ ...FORM, decision: 'undecided', decisionReason: '', reportedToAnpdAt: '' });
    const sent = await record({ ...FORM, reportedToAnpdAt: '2026-12-02T10:00' });
    const outcome = (await run(listLoad as Run, event('/admin/incidents', adminToken))) as { data: { incidents: { id: string; reported: boolean; fullReportBy: string | null }[] } };
    const reported = Object.fromEntries(outcome.data.incidents.map(incident => [incident.id, incident.reported]));
    expect([reported[id], reported[sent]]).toEqual([false, true]);
    const due = Object.fromEntries(outcome.data.incidents.map(incident => [incident.id, incident.fullReportBy]));
    expect([due[id], due[sent]]).toEqual([null, '2026-12-30']);
    expect(await run(detailLoad as Run, event(`/admin/incidents/${id}`, adminToken, undefined, id))).toMatchObject({ data: { values: { decision: 'undecided', decisionReason: '', reportedToAnpdAt: '' } } });
  });

  it('lists the latest discovery first', async () => {
    const older = await record({ ...FORM, occurredAt: '', discoveredAt: '2020-01-01T09:00' });
    const newer = await record({ ...FORM, occurredAt: '', discoveredAt: '2026-12-19T09:00' });
    const outcome = (await run(listLoad as Run, event('/admin/incidents', adminToken))) as { data: { incidents: { id: string }[] } };
    const ids = outcome.data.incidents.map(incident => incident.id);
    expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
  });

  it('refuses a bad form, keeping what was typed', async () => {
    const outcome = await run(list.default as Run, event('/admin/incidents', adminToken, { ...FORM, summary: '', decision: 'no_report', decisionReason: '' }));
    expect(outcome).toEqual({ failure: { status: 400, data: { errors: { summary: 'Describe what happened', decisionReason: 'Give the reason for the decision' }, values: { ...FORM, summary: '', decision: 'no_report', decisionReason: '' } } } });
  });

  it('shows and updates one incident', async () => {
    const id = await record();
    expect(await run(detailLoad as Run, event(`/admin/incidents/${id}`, adminToken, undefined, id))).toEqual({
      data: { id, values: { ...FORM }, recordedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/) as string, anpdNoticeBy: '2026-12-04', fullReportBy: null }
    });
    const update = { ...FORM, peopleAffected: '', occurredAt: '', reportedToAnpdAt: '2026-12-02T10:00', usersNotifiedAt: '2026-12-02T11:00', delayReason: 'None' };
    expect(await run(detail.default as Run, event(`/admin/incidents/${id}`, adminToken, update, id))).toEqual({ data: { saved: true } });
    const [row] = await app.connection.db.select().from(securityIncidents).where(eq(securityIncidents.id, id));
    expect(row).toMatchObject({ peopleAffected: null, occurredAt: null, reportedToAnpdAt: new Date('2026-12-02T13:00:00Z'), usersNotifiedAt: new Date('2026-12-02T14:00:00Z'), delayReason: 'None' });
    expect(row!.updatedAt.getTime()).toBeGreaterThan(row!.createdAt.getTime());
    expect((await run(detailLoad as Run, event(`/admin/incidents/${id}`, adminToken, undefined, id))) as { data: { values: Record<string, string> } }).toMatchObject({ data: { values: update } });
  });

  it('keeps who recorded an incident when it is updated', async () => {
    const id = await record();
    await app.connection.db.update(securityIncidents).set({ recordedBy: null }).where(eq(securityIncidents.id, id));
    expect(await run(detail.default as Run, event(`/admin/incidents/${id}`, adminToken, { ...FORM, summary: 'Changed' }, id))).toEqual({ data: { saved: true } });
    expect(await app.connection.db.select({ recordedBy: securityIncidents.recordedBy, summary: securityIncidents.summary }).from(securityIncidents).where(eq(securityIncidents.id, id))).toEqual([{ recordedBy: null, summary: 'Changed' }]);
  });

  it('refuses to run for a signed-out visitor, and records nothing', async () => {
    const id = await record();
    const before = (await app.connection.db.select({ id: securityIncidents.id }).from(securityIncidents)).length;
    for (const [action, built] of [
      [listLoad, event('/admin/incidents', undefined)],
      [list.default, event('/admin/incidents', undefined, FORM)],
      [detailLoad, event(`/admin/incidents/${id}`, undefined, undefined, id)],
      [detail.default, event(`/admin/incidents/${id}`, undefined, { ...FORM, summary: 'Changed' }, id)]
    ] as const) {
      await expect(run(action as Run, built)).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    }
    expect(await app.connection.db.select({ id: securityIncidents.id }).from(securityIncidents)).toHaveLength(before);
    expect((await app.connection.db.select({ summary: securityIncidents.summary }).from(securityIncidents).where(eq(securityIncidents.id, id)))[0]!.summary).toBe(FORM.summary);
  });

  it('refuses a bad update, and answers 404 for an unknown or malformed id', async () => {
    const id = await record();
    expect(await run(detail.default as Run, event(`/admin/incidents/${id}`, adminToken, { ...FORM, discoveredAt: 'yesterday' }, id))).toMatchObject({ failure: { status: 400, data: { errors: { discoveredAt: 'Enter a date and time' } } } });
    const unknown = crypto.randomUUID();
    for (const bad of [unknown, 'not-a-uuid']) {
      expect(await run(detailLoad as Run, event(`/admin/incidents/${bad}`, adminToken, undefined, bad))).toEqual({ error: { status: 404, message: 'Not Found' } });
      expect(await run(detail.default as Run, event(`/admin/incidents/${bad}`, adminToken, FORM, bad))).toEqual({ error: { status: 404, message: 'Not Found' } });
    }
  });

  it('answers 404 to a signed-in user who is not an admin, on every page and action, and records nothing', async () => {
    const id = await record();
    const before = (await app.connection.db.select({ id: securityIncidents.id }).from(securityIncidents)).length;
    expect(await run(listLoad as Run, event('/admin/incidents', memberToken))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await run(list.default as Run, event('/admin/incidents', memberToken, FORM))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await run(detailLoad as Run, event(`/admin/incidents/${id}`, memberToken, undefined, id))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await run(detail.default as Run, event(`/admin/incidents/${id}`, memberToken, { ...FORM, summary: 'Changed' }, id))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await app.connection.db.select({ id: securityIncidents.id }).from(securityIncidents)).toHaveLength(before);
    expect((await app.connection.db.select({ summary: securityIncidents.summary }).from(securityIncidents).where(eq(securityIncidents.id, id)))[0]!.summary).toBe(FORM.summary);
  });

  it('logs recording and updates, and a refused visitor', async () => {
    const logs = captureLogs();
    const built = await event('/admin/incidents', adminToken, FORM);
    Object.assign(built.locals, { log: logs.logger });
    const outcome = await outcomeOf(() => list.default!(built as never));
    const id = (outcome as { redirect: { location: string } }).redirect.location.split('/').pop();
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Security incident recorded', incidentId: id, recordedBy: adminId, decision: 'report' }]);
    const refused = await event('/admin/incidents', memberToken);
    Object.assign(refused.locals, { log: logs.logger });
    await outcomeOf(() => listLoad(refused as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Admin page refused to a user who is not an admin', userId: memberId });
    const missing = crypto.randomUUID();
    const update = await event(`/admin/incidents/${missing}`, adminToken, FORM, missing);
    Object.assign(update.locals, { log: logs.logger });
    await outcomeOf(() => detail.default!(update as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Security incident to update not found', incidentId: missing });
    const found = await event(`/admin/incidents/${id}`, adminToken, FORM, id);
    Object.assign(found.locals, { log: logs.logger });
    await outcomeOf(() => detail.default!(found as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Security incident updated', incidentId: id, decision: 'report', reported: false });
    const reported = await event(`/admin/incidents/${id}`, adminToken, { ...FORM, reportedToAnpdAt: '2026-12-02T10:00' }, id);
    Object.assign(reported.locals, { log: logs.logger });
    await outcomeOf(() => detail.default!(reported as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Security incident updated', incidentId: id, reported: true });
  });

  it('logs each read at debug level, with the count or whether it was found, and none of the contents', async () => {
    const id = await record();
    const logs = captureLogs();
    const withLogs = async (built: ReturnType<typeof event>) => Object.assign(await built, { locals: { ...(await built).locals, log: logs.logger } });
    const listed = (await outcomeOf(async () => listLoad((await withLogs(event('/admin/incidents', adminToken))) as never))) as { data: { incidents: unknown[] } };
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Security incidents listed', count: listed.data.incidents.length });
    await outcomeOf(async () => detailLoad((await withLogs(event(`/admin/incidents/${id}`, adminToken, undefined, id))) as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Security incident looked up', incidentId: id, found: true });
    const missing = crypto.randomUUID();
    await outcomeOf(async () => detailLoad((await withLogs(event(`/admin/incidents/${missing}`, adminToken, undefined, missing))) as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Security incident looked up', incidentId: missing, found: false });
    expect(logs.raw()).not.toContain(FORM.summary);
  });
});
