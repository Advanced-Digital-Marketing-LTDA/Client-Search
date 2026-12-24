import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { urlFor } from './global-setup.js';

export const TEST_TOKEN = '1|abcDEF123';
const DESTINATION = { uuid: 'destination-1', server: { uuid: 'server-1' } };

interface Variable {
  uuid: string;
  key: string;
  value: string | null;
  is_preview: boolean;
  is_buildtime: boolean;
  is_runtime: boolean;
}
interface StoredFile {
  uuid: string;
  mount_path: string;
  content: string | null;
  fs_path?: string;
}
export interface TestApplication {
  uuid: string;
  name: string;
  status: string;
  build_pack: string;
  git_repository: string;
  custom_docker_run_options: string | null;
  environment_id: number;
  destination: typeof DESTINATION;
  fqdn: string | null;
  include_source_commit_in_build: boolean;
  envs: Variable[];
  files: StoredFile[];
  /** The start options and variables of each deployment, as they were when it started. */
  deployed: { options: string | null; variables: Record<string, string | null> }[];
}
export interface TestDatabase {
  uuid: string;
  name: string;
  status: string;
  environment_id: number;
  internal_db_url: string;
  description: string | null;
  files: StoredFile[];
  starts: number;
  created: Record<string, unknown>;
}
interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
type Reply = { status?: number; body: unknown };

export interface CoolifyStandIn {
  origin: string;
  applications: TestApplication[];
  databases: TestDatabase[];
  /** Every request that changed something, oldest first, as `METHOD /path`. */
  changes: string[];
  /** How the next deployments end: `finished` unless set. */
  deploymentsEnd: string;
  /** What a resource's status becomes once it is started: `running:healthy` unless set. */
  startsAs: string;
  /** Every request that only read something, as `GET /path`. */
  looks: string[];
  /** Answers the change with this number, counted from 0, with a 500, once. */
  failChange: number | null;
  addApplication: (settings?: Partial<TestApplication>, variables?: Record<string, string | null>) => TestApplication;
  addDatabase: (settings?: Partial<TestDatabase>) => TestDatabase;
  close: () => Promise<void>;
}

const without = <Key extends string>(source: object, ...keys: Key[]) => Object.fromEntries(Object.entries(source).filter(([key]) => !keys.includes(key as Key)));
const newVariable = (key: string, value: string | null, preview: boolean, flags: Pick<Variable, 'is_buildtime' | 'is_runtime'>): Variable => ({ uuid: randomUUID(), key, value, is_preview: preview, ...flags });

const isFile = (file: Record<string, unknown>): file is Record<string, unknown> & Omit<StoredFile, 'uuid'> => [file.mount_path, file.content, file.fs_path ?? ''].every(value => typeof value === 'string');

function newApplication(settings: Partial<TestApplication>, variables: Record<string, string | null>): TestApplication {
  const flags = { is_buildtime: true, is_runtime: true };
  return {
    uuid: randomUUID(),
    name: 'client-search',
    status: 'exited:unhealthy',
    build_pack: 'dockerfile',
    git_repository: 'Example/Client-Search',
    custom_docker_run_options: null,
    environment_id: 7,
    destination: DESTINATION,
    fqdn: 'https://app.clientsearch.example',
    include_source_commit_in_build: false,
    envs: Object.entries(variables).flatMap(([key, value]) => [newVariable(key, value, false, flags), newVariable(key, value, true, flags)]),
    files: [],
    deployed: [],
    ...settings
  };
}

function newDatabase(settings: Partial<TestDatabase>): TestDatabase {
  const uuid = randomUUID();
  return { uuid, name: 'clientsearch-db', status: 'exited:unhealthy', environment_id: 7, internal_db_url: urlFor(`postgres://${uuid}:5432`, 'postgres', randomUUID(), 'postgres'), description: null, files: [], starts: 0, created: {}, ...settings };
}

/** Resources take a few looks to start, and then have the status that `startsAs` gives. */
function trackStarts(startsAs: () => string) {
  const waking = new Map<TestApplication | TestDatabase, number>();

  /** The status of a resource: `starting` for the first look after it was started. */
  const statusOf = (resource: TestApplication | TestDatabase) => {
    const looks = waking.get(resource);
    if (looks === undefined) return resource.status;
    if (looks > 0) waking.set(resource, looks - 1);
    else {
      waking.delete(resource);
      resource.status = startsAs();
    }
    return resource.status;
  };
  const shown = (resource: TestApplication | TestDatabase) => ({ ...without(resource, 'envs', 'files', 'deployed', 'created', 'starts'), status: statusOf(resource) });
  const wake = (resource: TestApplication | TestDatabase) => {
    resource.status = 'running:starting';
    waking.set(resource, 1);
  };
  return { shown, wake };
}

/** Answers requests on a free port of this machine with what `replyTo` makes of them and their JSON body. */
async function listen(replyTo: (request: IncomingMessage, body: Call['body']) => Reply): Promise<Pick<CoolifyStandIn, 'origin' | 'close'>> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { status = 200, body } = replyTo(request, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Call['body']);
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
  };
}

/**
 * A real HTTP server on this machine that keeps applications and databases the way Coolify 4.7 does, for the calls the
 * setup makes: a new variable gets a copy for previews, a clone takes over variables, files and start options, and a
 * resource takes a few looks to start.
 */
export async function startCoolifyStandIn(): Promise<CoolifyStandIn> {
  const deployments = new Map<string, { app: TestApplication; looks: number; end: string }>();
  const { shown, wake } = trackStarts(() => standIn.startsAs);

  function setVariables(app: TestApplication, data: { key: string; value: string; is_buildtime: boolean; is_runtime: boolean }[]): void {
    for (const { key, value, is_buildtime, is_runtime } of data) {
      const flags = { is_buildtime, is_runtime };
      const known = app.envs.find(entry => entry.key === key && !entry.is_preview);
      if (known) Object.assign(known, { value, ...flags });
      else app.envs.push(newVariable(key, value, false, flags), newVariable(key, value, true, flags));
    }
  }

  function start(app: TestApplication): Reply {
    const uuid = randomUUID();
    app.deployed.push({ options: app.custom_docker_run_options, variables: Object.fromEntries(app.envs.filter(entry => entry.is_runtime && !entry.is_preview).map(({ key, value }) => [key, value])) });
    deployments.set(uuid, { app, looks: 2, end: standIn.deploymentsEnd });
    return { body: { message: 'Deployment request queued.', deployment_uuid: uuid } };
  }

  function look(uuid: string): Reply {
    const deployment = deployments.get(uuid)!;
    const status = ['', 'in_progress', 'queued'][deployment.looks] || deployment.end;
    if (deployment.looks > 0) deployment.looks -= 1;
    else if (deployment.end === 'finished') wake(deployment.app);
    return { body: { status } };
  }

  function clone(app: TestApplication, { name, destination_uuid: destination }: Record<string, unknown>): Reply {
    if (destination !== DESTINATION.uuid) return { status: 404, body: { message: 'Destination not found.' } };
    const copy = standIn.addApplication({ ...structuredClone(app), uuid: randomUUID(), name: String(name), status: 'exited:unhealthy', fqdn: 'http://generated.example', deployed: [] });
    copy.envs.forEach(entry => (entry.uuid = randomUUID()));
    return { status: 201, body: { uuid: copy.uuid, message: 'Application cloned.' } };
  }

  function createDatabase(body: Record<string, unknown>): Reply {
    const place = { project_uuid: 'project-2', environment_uuid: 'environment-7', server_uuid: DESTINATION.server.uuid, destination_uuid: DESTINATION.uuid };
    if (Object.entries(place).some(([key, value]) => body[key] !== value)) return { status: 404, body: { message: 'Not found.' } };
    const made = standIn.addDatabase({ name: String(body.name), description: String(body.description), created: body });
    return { status: 201, body: { uuid: made.uuid, internal_db_url: made.internal_db_url } };
  }

  const appAt = (uuid: string) => standIn.applications.find(app => app.uuid === uuid)!;
  const databaseAt = (uuid: string) => standIn.databases.find(database => database.uuid === uuid)!;
  const filesOf = (kind: string, uuid: string) => (kind === 'applications' ? appAt(uuid) : databaseAt(uuid)).files;
  const routes: [RegExp, (call: Call, ...parts: string[]) => Reply][] = [
    [/^GET \/applications$/, () => ({ body: standIn.applications.map(shown) })],
    [/^GET \/databases$/, () => ({ body: standIn.databases.map(shown) })],
    [/^GET \/projects$/, () => ({ body: [{ uuid: 'project-1' }, { uuid: 'project-2' }] })],
    [/^GET \/projects\/project-(\d)$/, (_call, number) => ({ body: { uuid: `project-${number}`, environments: number === '1' ? [{ id: 1, uuid: 'environment-1' }] : [{ id: 6, uuid: 'environment-6' }, { id: 7, uuid: 'environment-7' }] } })],
    [/^POST \/databases\/postgresql$/, ({ body }) => createDatabase(body)],
    [/^POST \/databases\/([^/]+)\/start$/, (_call, uuid) => {
      databaseAt(uuid!).starts += 1;
      wake(databaseAt(uuid!));
      return { body: { message: 'Database starting request queued.' } };
    }],
    [/^GET \/(applications|databases)\/([^/]+)$/, (_call, kind, uuid) => ({ body: shown(kind === 'applications' ? appAt(uuid!) : databaseAt(uuid!)) })],
    [/^GET \/(applications|databases)\/([^/]+)\/storages$/, (_call, kind, uuid) => ({ body: { persistent_storages: [], file_storages: filesOf(kind!, uuid!) } })],
    [/^POST \/(applications|databases)\/([^/]+)\/storages$/, ({ body }, kind, uuid) => {
      const { type, ...file } = body;
      if (type !== 'file' || !isFile(file)) return { status: 422, body: { message: 'Validation failed.' } };
      filesOf(kind!, uuid!).push({ uuid: randomUUID(), ...file });
      return { status: 201, body };
    }],
    [/^DELETE \/applications\/([^/]+)\/storages\/([^/]+)$/, (_call, uuid, file) => {
      const app = appAt(uuid!);
      app.files = app.files.filter(entry => entry.uuid !== file);
      return { body: { message: 'Storage deleted.' } };
    }],
    [/^GET \/applications\/([^/]+)\/envs$/, (_call, uuid) => ({ body: appAt(uuid!).envs })],
    [/^PATCH \/applications\/([^/]+)\/envs\/bulk$/, ({ body }, uuid) => {
      setVariables(appAt(uuid!), body.data as Parameters<typeof setVariables>[1]);
      return { status: 201, body: [] };
    }],
    [/^DELETE \/applications\/([^/]+)\/envs\/([^/]+)$/, (_call, uuid, variable) => {
      const app = appAt(uuid!);
      app.envs = app.envs.filter(entry => entry.uuid !== variable);
      return { body: { message: 'Environment variable deleted.' } };
    }],
    [/^PATCH \/applications\/([^/]+)$/, ({ body }, uuid) => {
      Object.assign(appAt(uuid!), without(body, 'domains'), 'domains' in body ? { fqdn: body.domains || null } : {});
      return { body: { uuid } };
    }],
    [/^POST \/applications\/([^/]+)\/clone$/, ({ body }, uuid) => clone(appAt(uuid!), body)],
    [/^POST \/applications\/([^/]+)\/stop$/, (_call, uuid) => {
      appAt(uuid!).status = 'exited:unhealthy';
      return { body: { message: 'Application stopping request queued.' } };
    }],
    [/^POST \/applications\/([^/]+)\/start$/, (_call, uuid) => start(appAt(uuid!))],
    [/^GET \/deployments\/([^/]+)$/, (_call, uuid) => look(uuid!)]
  ];

  /** Whether this request is the change that `failChange` names. */
  function failsNow({ method }: IncomingMessage): boolean {
    if (method === 'GET' || standIn.failChange !== standIn.changes.length) return false;
    standIn.failChange = null;
    return true;
  }

  function replyTo(request: IncomingMessage, body: Call['body']): Reply {
    if (request.headers.authorization !== `Bearer ${TEST_TOKEN}`) return { status: 401, body: { message: 'Unauthenticated.' } };
    const name = `${request.method} ${request.url?.replace(/^\/api\/v1/, '')}`;
    const [pattern, handle] = routes.find(([route]) => route.test(name)) ?? [];
    if (!pattern || !handle) return { status: 404, body: { message: `Not found: ${name}` } };
    if (failsNow(request)) return { status: 500, body: { message: 'Server Error' } };
    (request.method === 'GET' ? standIn.looks : standIn.changes).push(name);
    return handle({ method: request.method!, path: request.url!, body }, ...pattern.exec(name)!.slice(1));
  }

  const { origin, close } = await listen(replyTo);
  const standIn: CoolifyStandIn = {
    origin,
    applications: [],
    databases: [],
    changes: [],
    deploymentsEnd: 'finished',
    startsAs: 'running:healthy',
    looks: [],
    failChange: null,
    addApplication(settings = {}, variables = {}) {
      const app = newApplication(settings, variables);
      standIn.applications.push(app);
      return app;
    },
    addDatabase(settings = {}) {
      const made = newDatabase(settings);
      standIn.databases.push(made);
      return made;
    },
    close
  };
  return standIn;
}
