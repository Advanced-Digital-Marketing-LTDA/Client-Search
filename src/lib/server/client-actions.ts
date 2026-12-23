import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { addressOf } from '../address.js';
import { failedEmails } from './alerts/email.js';
import { HOURS, isTimeZone, TIME_ZONES } from './alerts/schedule.js';
import { isReachable } from './alerts/tasks.js';
import { appServices } from './app.js';
import { clientsOf, NoSuchSearch, saveClient, type ClientFields } from './clients.js';
import { MOST_TASKS } from './db/schema.js';
import { webDatabase } from './db/web.js';
import { type FieldErrors } from './forms.js';
import { httpError } from './http-error.js';
import { searchesOf } from './runner/searches.js';
import { waitsOf } from './search-builder.js';
import { ownWorkspace, type OwnedWorkspace } from './workspaces.js';

/** The fields of a client's form as they are typed. */
export interface ClientValues {
  name: string;
  tasksPerDay: string;
  hour: string;
  timeZone: string;
  notify: boolean;
  email: boolean;
  searches: string[];
  /** The searches it had when the form was opened. */
  had: string[];
}

/** A new client before its user changes anything: one task a day at 9; the page fills in the time zone of its browser. */
const NEW_CLIENT: ClientValues = { name: '', tasksPerDay: '1', hour: '9', timeZone: '', notify: true, email: false, searches: [], had: [] };

const clientForm = z
  .object({
    name: z.string().trim().min(1, 'Name this client.').max(100, 'Use at most 100 characters.'),
    tasksPerDay: z.string().trim().regex(/^\d{1,3}$/, `Use a whole number from 1 to ${MOST_TASKS}.`).transform(Number).refine(tasks => tasks >= 1 && tasks <= MOST_TASKS, `Use a whole number from 1 to ${MOST_TASKS}.`),
    hour: z.string().regex(/^(?:1?\d|2[0-3])$/, 'Pick an hour.').transform(Number),
    timeZone: z.string().refine(isTimeZone, 'Pick your time zone.'),
    notify: z.boolean(),
    email: z.boolean(),
    searches: z.array(z.uuid('Pick from the list.')),
    had: z.array(z.uuid('Open this form again.'))
  })
  .transform(({ searches, had, ...fields }): ClientFields => ({ ...fields, searchIds: [...new Set(searches)], hadIds: had }));

/** Reads the form's fields as they were typed. A field that was not sent reads as empty. */
function clientValuesIn(form: FormData): ClientValues {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const list = (name: string) => form.getAll(name).filter(value => typeof value === 'string');
  return { name: text('name'), tasksPerDay: text('tasksPerDay'), hour: text('hour'), timeZone: text('timeZone'), notify: form.has('notify'), email: form.has('email'), searches: list('searches'), had: list('had') };
}

type Event = Pick<RequestEvent, 'locals'>;

/** The workspace whose clients the signed-in user may see and change. */
export const clientWorkspace = (event: Event) => ownWorkspace(event, 'clients');

/** A client's searches, with the keys each waits for, and when an email of its tasks failed last. */
export interface ClientStanding {
  searches: { id: string; name: string; paused: boolean; keyless: string[] }[];
  emailFailedAt: Date | null;
}

/** What keeps a workspace's clients from their tasks: whether its searches wait for credits, whether its notifications reach anyone, and how each client stands. */
export async function standingsOf({ locals }: Event, workspace: OwnedWorkspace) {
  const { db } = webDatabase();
  const now = new Date();
  const searches = await searchesOf(db, locals.log, workspace.id);
  const { wait, keylessFor } = await waitsOf(db, locals.log, appServices().keys, workspace);
  const failed = await failedEmails(db, locals.log, workspace.id, now);
  const standingOf = (clientId: string): ClientStanding => ({
    searches: searches.filter(search => search.clientId === clientId).map(search => ({ id: search.id, name: search.name, paused: search.pausedAt !== null, keyless: keylessFor(search) })),
    emailFailedAt: failed.get(clientId) ?? null
  });
  return { wait, reachable: await isReachable(db, workspace.id, now), standingOf };
}

/** What the form of a client shows, new or the one `clientId` names; a 404 when the workspace has no such client. */
export async function loadClientForm(event: Event, clientId: string | null) {
  const workspace = await clientWorkspace(event);
  const { db } = webDatabase();
  const { log } = event.locals;
  const clients = await clientsOf(db, log, workspace.id);
  const client = clients.find(each => each.id === clientId);
  if (clientId !== null && !client) httpError(event.locals, 404, 'Not Found');
  const searches = await searchesOf(db, log, workspace.id);
  const had = searches.filter(search => search.clientId === clientId).map(search => search.id);
  const values: ClientValues = client
    ? { name: client.name, tasksPerDay: String(client.tasksPerDay), hour: String(client.hour), timeZone: client.timeZone, notify: client.notify, email: client.email, searches: had, had }
    : NEW_CLIENT;
  const otherOf = (id: string | null) => clients.find(each => each.id === id && each.id !== clientId)?.name ?? null;
  return { clientForm: { values, hours: HOURS, timeZones: TIME_ZONES, mostTasks: MOST_TASKS, searches: searches.map(search => ({ id: search.id, name: search.name, otherClient: otherOf(search.clientId), alerts: search.emailFrequency !== null || search.notifySince !== null })) } };
}
export type ClientForm = Awaited<ReturnType<typeof loadClientForm>>['clientForm'];

const clientError = (status: number, errors: FieldErrors, values: ClientValues) => fail(status, { errors, values });

/** Saves the form's client, new or in place of the one `clientId` names, and goes to its tasks. */
export async function saveClientAction(event: Event & Pick<RequestEvent, 'request'>, clientId: string | null) {
  const workspace = await clientWorkspace(event);
  const { log } = event.locals;
  const values = clientValuesIn(await event.request.formData());
  const parsed = clientForm.safeParse(values);
  if (!parsed.success) {
    const errors: FieldErrors = {};
    for (const issue of parsed.error.issues) errors[String(issue.path[0])] ??= issue.message;
    log.info({ workspaceId: workspace.id, clientId, fields: Object.keys(errors) }, 'Client refused: some fields are not valid');
    return clientError(400, errors, values);
  }
  let saved: string | null;
  try {
    saved = await saveClient({ db: webDatabase().db, logger: log, now: new Date() }, { workspaceId: workspace.id, clientId }, parsed.data);
  } catch (err) {
    // `saveClient` has logged it: the search was deleted while the form was open.
    if (err instanceof NoSuchSearch) return clientError(409, { searches: 'A search you picked is not there any more. Check the list and save again.' }, values);
    throw err;
  }
  if (saved === null) httpError(event.locals, 404, 'Not Found');
  redirect(303, addressOf(['app', 'clients', saved]));
}
