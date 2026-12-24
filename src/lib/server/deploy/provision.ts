import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AskCoolify } from './coolify.js';
import { certificateIn, hostOf, tlsScript } from './database-tls.js';

export const DATABASE_NAME = 'clientsearch-db';
export const WORKER_NAME = 'clientsearch-worker';
const DATABASE_IMAGE = 'postgres:18-alpine';
/** Tells a database this setup made from any other of the same name, from before its first start. */
const DATABASE_DESCRIPTION = 'Made by the Set up Coolify workflow';
/** Where the web server and the worker find the database's certificate. */
const CERTIFICATE_PATH = '/etc/ssl/certs/clientsearch-db.crt';
const TLS_SCRIPT_PATH = '/docker-entrypoint-initdb.d/clientsearch-tls.sh';

/** The Custom Docker Options that run `steps` one after the other when the container starts, and then `server`, which never sees the owner's or the superuser's connection. */
function startWith(steps: string[], server: string): string {
  const commands = [...steps.map(step => `node build/cli/${step}.js`), 'unset MIGRATION_DATABASE_URL DATABASE_SETUP_URL', `exec node build/cli/${server}.js`];
  return `--entrypoint "sh -c '${commands.join(' && ')}'"`;
}
/** The web server's first start makes the roles and the database too. */
export const FIRST_START = startWith(['setup-database', 'migrate'], 'serve');
export const WEB_START = startWith(['migrate'], 'serve');
export const WORKER_START = startWith(['migrate'], 'worker');

/** How the app reaches the database: as the superuser at `url`, checking it against `certificate`. */
interface Connection {
  url: URL;
  certificate: string;
}

/** An application, as the calls that change it need it. */
interface Named {
  uuid: string;
  name: string;
}

/** An id goes into the paths of later calls, so it holds nothing that could change where they go. */
const uuid = z.string().regex(/^[\w-]+$/);
const id = z.object({ uuid });
const HEALTHY = 'running:healthy';
const nothing = z.unknown();
/** The variables that connect the web server and the worker alike. */
const URL_VARIABLES = ['DATABASE_URL', 'MIGRATION_DATABASE_URL'];

const application = id.extend({
  name: z.string(),
  status: z.string(),
  build_pack: z.string(),
  git_repository: z.string(),
  custom_docker_run_options: z.string().nullish(),
  environment_id: z.number(),
  destination: id.extend({ server: id })
});
type Application = z.infer<typeof application>;
const database = id.extend({ name: z.string(), status: z.string(), environment_id: z.number(), internal_db_url: z.string(), description: z.string().nullish() });
type Database = z.infer<typeof database>;
const project = id.extend({ environments: z.array(id.extend({ id: z.number() })) });
const variable = id.extend({ key: z.string(), value: z.string().nullish(), is_preview: z.boolean() });
type Variable = z.infer<typeof variable>;
const storages = z.object({ file_storages: z.array(id.extend({ mount_path: z.string(), content: z.string().nullish() })) });
const deploymentQueued = z.object({ deployment_uuid: uuid });
const deployment = z.object({ status: z.string() });

export interface Provisioning {
  ask: AskCoolify;
  logger: Logger;
  /** The app's GitHub repository, as owner/name. */
  repository: string;
  /** How long to wait between looks at what Coolify is doing, and for how many looks. */
  poll: { everyMs: number; times: number };
}

/** Whether a Coolify application is built from a GitHub repository, whichever way it reaches it: owner/name, an https address or an SSH one. */
export function buildsFrom(gitRepository: string, repository: string): boolean {
  const path = gitRepository.toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
  const wanted = repository.toLowerCase();
  return path === wanted || path.endsWith(`/${wanted}`) || path.endsWith(`:${wanted}`);
}

const isWorker = ({ name, custom_docker_run_options: options }: Application) => name === WORKER_NAME || (options ?? '').includes('build/cli/worker.js');

/** The one item of a list, or null when it is empty. More than one fails, naming them, since choosing could change the wrong one. */
function onlyOne<Item extends Named>(items: Item[], what: string): Item | null {
  if (items.length < 2) return items[0] ?? null;
  const names = items.map(({ name, uuid }) => `${name} (${uuid})`);
  throw new Error(`Coolify has ${items.length} ${what}: ${names.join(', ')}. Delete the ones you do not use and run this again`);
}

/** The web server's application and, once there is one, the worker's. */
async function findApplications({ ask, repository }: Provisioning): Promise<{ web: Application; worker: Application | null }> {
  const ours = (await ask('GET', '/applications', z.array(application))).filter(({ git_repository: from }) => buildsFrom(from, repository));
  const web = onlyOne(ours.filter(app => !isWorker(app)), `web servers built from ${repository}`);
  if (web === null) throw new Error(`Coolify has no application built from ${repository}. Add it first, as docs/DEPLOYMENT.md says`);
  if (web.build_pack !== 'dockerfile') throw new Error(`${web.name} uses the ${web.build_pack} build pack. Set it to Dockerfile and run this again`);
  const options = web.custom_docker_run_options ?? '';
  if (options !== '' && !/^--entrypoint "[^"]*"$/.test(options)) throw new Error(`${web.name} has Custom Docker Options this would overwrite: ${options}`);
  return { web, worker: onlyOne(ours.filter(isWorker), `workers built from ${repository}`) };
}

/** Looks again and again until `look` gives an answer, and fails once it has looked often enough. */
async function waitFor<Seen>({ poll }: Provisioning, what: string, look: () => Promise<Seen | null>): Promise<Seen> {
  for (let looks = 0; looks < poll.times; looks++) {
    const seen = await look();
    if (seen !== null) return seen;
    await sleep(poll.everyMs);
  }
  throw new Error(`Gave up waiting for ${what}. Look at its log in Coolify, then run this again`);
}

/** Waits until Coolify reports a resource healthy. */
async function waitUntilHealthy(provisioning: Provisioning, { path, name }: { path: string; name: string }): Promise<void> {
  const status = z.object({ status: z.string() });
  await waitFor(provisioning, `${name} to be healthy`, async () => ((await provisioning.ask('GET', path, status)).status === HEALTHY ? true : null));
  provisioning.logger.info({ name }, 'Running and healthy');
}

/** The names Coolify's API needs to put a new resource where the web server is. */
async function placeOf({ ask }: Provisioning, web: Application) {
  for (const { uuid } of await ask('GET', '/projects', z.array(id))) {
    const { environments } = await ask('GET', `/projects/${uuid}`, project);
    const environment = environments.find(({ id: number }) => number === web.environment_id);
    if (environment) return { project_uuid: uuid, environment_uuid: environment.uuid, server_uuid: web.destination.server.uuid, destination_uuid: web.destination.uuid };
  }
  throw new Error(`No project of this Coolify team holds ${web.name}`);
}

const fileAt = async ({ ask }: Provisioning, resource: string, path: string) => (await ask('GET', `${resource}/storages`, storages)).file_storages.find(file => file.mount_path === path) ?? null;

const databasesOf = ({ ask }: Provisioning) => ask('GET', '/databases', z.array(database));

/** The database this setup made next to the web server, or null when there is none yet. */
function findDatabase(all: Database[], web: Application): Database | null {
  return onlyOne(all.filter(({ name, environment_id: environment }) => name === DATABASE_NAME && environment === web.environment_id), `databases named ${DATABASE_NAME}`);
}

async function createDatabase(provisioning: Provisioning, web: Application): Promise<Database> {
  const { ask, logger } = provisioning;
  await ask('POST', '/databases/postgresql', id, { ...(await placeOf(provisioning, web)), name: DATABASE_NAME, description: DATABASE_DESCRIPTION, image: DATABASE_IMAGE, is_public: false, instant_deploy: false });
  const created = findDatabase(await databasesOf(provisioning), web);
  if (created === null) throw new Error('Coolify created the database but does not list it');
  logger.info({ database: created.uuid }, 'Database created');
  return created;
}

/** Has the database running with its certificate, which it gets before its first start. One that already runs keeps its settings, its data and its container. */
async function startDatabase(provisioning: Provisioning, found: Database): Promise<Connection> {
  const { ask, logger } = provisioning;
  const path = `/databases/${found.uuid}`;
  const running = found.status.startsWith('running');
  let script = (await fileAt(provisioning, path, TLS_SCRIPT_PATH))?.content ?? null;
  if (script === null) {
    if (running || found.description !== DATABASE_DESCRIPTION) throw new Error(`The database ${DATABASE_NAME} was not made by this setup. Rename it in Coolify and run this again`);
    script = await tlsScript(found.uuid, logger);
    // Coolify empties its own folder for initialisation scripts at each start, so the file is kept beside it.
    await ask('POST', `${path}/storages`, nothing, { type: 'file', fs_path: 'clientsearch-tls.sh', mount_path: TLS_SCRIPT_PATH, content: script });
    logger.info({ database: found.uuid }, 'Database given its certificate');
  }
  if (!running) await ask('POST', `${path}/start`, nothing);
  await waitUntilHealthy(provisioning, { path, name: DATABASE_NAME });
  return { url: new URL(found.internal_db_url), certificate: certificateIn(script) };
}

const variablesOf = async ({ ask }: Provisioning, { uuid }: Named) => ask('GET', `/applications/${uuid}/envs`, z.array(variable));
/** A variable of the live app, not its copy for preview deployments. */
const liveVariable = (variables: Variable[], key: string) => variables.find(entry => entry.key === key && !entry.is_preview);
const valueOf = (variables: Variable[], key: string) => liveVariable(variables, key)?.value ?? '';
const isRunning = ({ custom_docker_run_options: options, status }: Application, start: string) => options === start && status === HEALTHY;

async function deleteVariables({ ask }: Provisioning, app: Named, variables: Variable[]): Promise<void> {
  for (const { uuid } of variables) await ask('DELETE', `/applications/${app.uuid}/envs/${uuid}`, nothing);
}

/** Sets variables of the live app alone. Coolify copies each new one for preview deployments, which would then migrate the live database, so the copies go. */
async function setVariables(provisioning: Provisioning, app: Named, values: Record<string, string>): Promise<void> {
  const data = Object.entries(values).map(([key, value]) => ({ key, value, is_preview: false, is_literal: true, is_runtime: true, is_buildtime: false }));
  await provisioning.ask('PATCH', `/applications/${app.uuid}/envs/bulk`, nothing, { data });
  const copies = (await variablesOf(provisioning, app)).filter(({ key, is_preview: preview }) => preview && key in values);
  await deleteVariables(provisioning, app, copies);
}

const foreignCertificate = (app: string, cause?: unknown) => new Error(`The file at ${CERTIFICATE_PATH} of ${app} is not the certificate of ${DATABASE_NAME}. Delete it under Persistent Storage and run this again`, { cause });

/** Whether an application has the certificate to check the database against. Another file in its place fails. */
async function hasCertificate(provisioning: Provisioning, { uuid, name }: Named, certificate: string): Promise<boolean> {
  const given = await fileAt(provisioning, `/applications/${uuid}`, CERTIFICATE_PATH);
  if (given === null) return false;
  if (given.content?.trim() !== certificate.trim()) throw foreignCertificate(name);
  return true;
}

const giveCertificate = ({ ask }: Provisioning, { uuid }: Named, certificate: string) => ask('POST', `/applications/${uuid}/storages`, nothing, { type: 'file', mount_path: CERTIFICATE_PATH, content: certificate });

/** Deploys an application and waits until its new version is healthy. */
async function deploy(provisioning: Provisioning, { uuid, name }: Named): Promise<void> {
  const { ask, logger } = provisioning;
  const { deployment_uuid: queued } = await ask('POST', `/applications/${uuid}/start`, deploymentQueued);
  logger.info({ name, deployment: queued }, 'Deployment started');
  const ended = await waitFor(provisioning, `the deployment of ${name}`, async () => {
    const { status } = await ask('GET', `/deployments/${queued}`, deployment);
    return status === 'queued' || status === 'in_progress' ? null : status;
  });
  if (ended !== 'finished') throw new Error(`The deployment of ${name} ended as ${ended}. Look at its log in Coolify, then run this again`);
  await waitUntilHealthy(provisioning, { path: `/applications/${uuid}`, name });
}

/** The app's connection to the database as one role. */
function roleUrl(server: URL, login: { role: string; password: string; database: string }): string {
  const url = new URL(server);
  url.username = login.role;
  url.password = login.password;
  url.pathname = `/${login.database}`;
  url.search = new URLSearchParams({ sslmode: 'verify-full', sslrootcert: CERTIFICATE_PATH }).toString();
  return url.href;
}

/** The database that an application's certificate names and Coolify no longer has. Null when it has no certificate, or when the database is still there under another name. */
async function deletedHost(provisioning: Provisioning, { uuid, name }: Application, databases: Database[]): Promise<string | null> {
  const file = await fileAt(provisioning, `/applications/${uuid}`, CERTIFICATE_PATH);
  if (file === null) return null;
  let host: string | null;
  try {
    host = hostOf(file.content ?? '');
  } catch (err) {
    provisioning.logger.error({ name, err }, 'The certificate could not be read');
    throw foreignCertificate(name, err);
  }
  if (host === null) throw foreignCertificate(name);
  return databases.some(database => database.uuid === host) ? null : host;
}

/** Takes away what connected an application to a database that was deleted. The certificate goes last, since it tells the next run what this one left. */
async function disconnect(provisioning: Provisioning, app: Application): Promise<void> {
  const { ask, logger } = provisioning;
  const path = `/applications/${app.uuid}`;
  const spent = (await variablesOf(provisioning, app)).filter(({ key }) => [...URL_VARIABLES, 'DATABASE_SETUP_URL'].includes(key));
  await deleteVariables(provisioning, app, spent);
  const file = await fileAt(provisioning, path, CERTIFICATE_PATH);
  if (file !== null) await ask('DELETE', `${path}/storages/${file.uuid}`, nothing);
  logger.info({ name: app.name }, 'Its database was deleted, so its connection goes too');
}

/** Refuses to point an application away from a database elsewhere, which may hold data. `host` is this setup's own database. */
async function checkNotElsewhere(provisioning: Provisioning, app: Application, host: string | null): Promise<void> {
  const variables = await variablesOf(provisioning, app);
  const { name } = app;
  for (const { key, value } of URL_VARIABLES.flatMap(url => liveVariable(variables, url) ?? [])) {
    if (value == null) throw new Error(`Coolify does not show the value of ${key} of ${name}. Give the token the read:sensitive permission, unlock the variable if it is locked, and run this again`);
    const at = URL.parse(value)?.hostname;
    if (value !== '' && ![host, '127.0.0.1', 'localhost'].includes(at ?? '')) throw new Error(`${key} of ${name} already points to ${at ?? 'something that is not a URL'}. Delete the variable if nothing there is needed, and run this again`);
  }
}

/** The password a variable already holds for this database, or a new one. Keeping it means that a version still running is never locked out. */
function passwordFor(variables: Variable[], key: string, host: string): string {
  const held = URL.parse(valueOf(variables, key));
  return held?.hostname === host ? held.password : randomBytes(32).toString('hex');
}

/**
 * Connects the web server to the database, unless it already runs on it: its first start makes the roles and the
 * tables, and what only that start needs is deleted afterwards. The start command changes first and changes back last,
 * so a run that stops in between is seen by the next one.
 */
async function connectWeb(provisioning: Provisioning, web: Application, { url, certificate }: Connection): Promise<void> {
  const { ask, logger } = provisioning;
  const path = `/applications/${web.uuid}`;
  const variables = await variablesOf(provisioning, web);
  const certified = await hasCertificate(provisioning, web, certificate);
  const setUp = URL_VARIABLES.every(key => URL.parse(valueOf(variables, key))?.hostname === url.hostname) && !variables.some(({ key }) => key === 'DATABASE_SETUP_URL');
  const connected = setUp && certified;
  if (connected && isRunning(web, WEB_START)) {
    logger.info({ name: web.name }, 'Already connected to the database');
    return;
  }
  await ask('PATCH', path, nothing, { custom_docker_run_options: FIRST_START, include_source_commit_in_build: true });
  if (!certified) await giveCertificate(provisioning, web, certificate);
  await setVariables(provisioning, web, {
    DATABASE_SETUP_URL: roleUrl(url, { role: url.username, password: url.password, database: 'postgres' }),
    MIGRATION_DATABASE_URL: roleUrl(url, { role: 'clientsearch_owner', password: passwordFor(variables, 'MIGRATION_DATABASE_URL', url.hostname), database: 'clientsearch' }),
    DATABASE_URL: roleUrl(url, { role: 'clientsearch_app', password: passwordFor(variables, 'DATABASE_URL', url.hostname), database: 'clientsearch' })
  });
  await deploy(provisioning, web);
  const spent = (await variablesOf(provisioning, web)).filter(({ key }) => key === 'DATABASE_SETUP_URL');
  await deleteVariables(provisioning, web, spent);
  await ask('PATCH', path, nothing, { custom_docker_run_options: WEB_START });
  logger.info({ name: web.name }, 'Connected to the database');
}

/** Copies the web server, with its variables, into an application for the worker. */
async function createWorker({ ask, logger }: Provisioning, web: Application): Promise<Application> {
  const { uuid } = await ask('POST', `/applications/${web.uuid}/clone`, id, { destination_uuid: web.destination.uuid, name: WORKER_NAME });
  logger.info({ worker: uuid }, 'Worker created');
  return ask('GET', `/applications/${uuid}`, application);
}

/** Runs the worker beside the web server on the same database. One that needs a change is stopped first, so a run that ends before its deployment does is seen by the next one. */
async function ensureWorker(provisioning: Provisioning, web: Application, worker: Application, certificate: string): Promise<void> {
  const { ask, logger } = provisioning;
  const path = `/applications/${worker.uuid}`;
  const [wanted, given] = [await variablesOf(provisioning, web), await variablesOf(provisioning, worker)];
  const urls = Object.fromEntries(URL_VARIABLES.map(key => [key, valueOf(wanted, key)]));
  const certified = await hasCertificate(provisioning, worker, certificate);
  const connected = certified && Object.entries(urls).every(([key, value]) => valueOf(given, key) === value);
  if (connected && isRunning(worker, WORKER_START)) {
    logger.info({ name: worker.name }, 'Already running');
    return;
  }
  if (worker.status.startsWith('running')) {
    await ask('POST', `${path}/stop`, nothing);
    await waitFor(provisioning, `${worker.name} to stop`, async () => ((await ask('GET', path, application)).status.startsWith('exited') ? true : null));
  }
  if (!certified) await giveCertificate(provisioning, worker, certificate);
  await setVariables(provisioning, worker, urls);
  // It serves no pages, so it gives up the address Coolify made for the copy.
  await ask('PATCH', path, nothing, { custom_docker_run_options: WORKER_START, domains: '' });
  await deploy(provisioning, worker);
}

/** Checks, before anything changes, that no application uses another database, and returns those left connected to one that this setup made and someone deleted. */
async function checkConnections(provisioning: Provisioning, apps: Application[], { databases, found }: { databases: Database[]; found: Database | null }): Promise<Application[]> {
  const left: Application[] = [];
  for (const app of apps) {
    const deleted = found === null ? await deletedHost(provisioning, app, databases) : null;
    await checkNotElsewhere(provisioning, app, found === null ? deleted : new URL(found.internal_db_url).hostname);
    if (deleted !== null) left.push(app);
  }
  return left;
}

/**
 * Gives the web server that Coolify builds from this repository what it needs to run: a Postgres database of its own
 * and the worker. The database is a resource apart from the two applications, so a push to the repository deploys those
 * and never touches it. Safe to run again: it leaves what already runs as it is and finishes what an earlier run did not.
 */
export async function provision(provisioning: Provisioning): Promise<void> {
  const { web, worker } = await findApplications(provisioning);
  const databases = await databasesOf(provisioning);
  const found = findDatabase(databases, web);
  const left = await checkConnections(provisioning, worker === null ? [web] : [web, worker], { databases, found });
  for (const app of left) await disconnect(provisioning, app);
  const connection = await startDatabase(provisioning, found ?? (await createDatabase(provisioning, web)));
  await connectWeb(provisioning, web, connection);
  await ensureWorker(provisioning, web, worker ?? (await createWorker(provisioning, web)), connection.certificate);
}
