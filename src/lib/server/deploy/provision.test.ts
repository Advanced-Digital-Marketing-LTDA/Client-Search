import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { databaseUrl } from '../env.js';
import { startCoolifyStandIn, TEST_TOKEN, type CoolifyStandIn, type TestApplication } from '../testing/coolify.js';
import { captureLogs } from '../testing/log-capture.js';
import { coolifyAt } from './coolify.js';
import { certificateIn } from './database-tls.js';
import { buildsFrom, FIRST_START, provision, WEB_START, WORKER_START } from './provision.js';

let coolify: CoolifyStandIn;
beforeEach(async () => {
  coolify = await startCoolifyStandIn();
});
afterEach(() => coolify.close());

/** Runs the setup against the stand-in, and returns its log. */
async function run(times = 10) {
  const logs = captureLogs('provision');
  const ask = coolifyAt({ url: coolify.origin, token: TEST_TOKEN }, logs.logger, new AbortController().signal);
  await provision({ ask, logger: logs.logger, repository: 'example/client-search', poll: { everyMs: 1, times } });
  return logs;
}

const LOCAL = 'postgres://clientsearch_app:change-me-app@127.0.0.1:5432/clientsearch?sslmode=disable';
/** A variable's value on an application, not its copy for previews. */
const valueOn = (app: TestApplication, key: string) => app.envs.find(entry => entry.key === key && !entry.is_preview)?.value;
const worker = () => coolify.applications.find(app => app.name === 'clientsearch-worker')!;
const partsOf = (value: string | null | undefined) => {
  const { username, password, hostname, port, pathname, searchParams } = new URL(value!);
  return { username, password, hostname, port, pathname, query: Object.fromEntries(searchParams) };
};

describe('provision', () => {
  it('creates the database, starts the web server on it and adds the worker', async () => {
    const web = coolify.addApplication({}, { DATABASE_URL: LOCAL, SMTP_URL: 'smtps://mail.example' });
    const logs = await run();

    expect(coolify.databases).toHaveLength(1);
    const [database] = coolify.databases;
    expect(database).toMatchObject({ name: 'clientsearch-db', starts: 1, status: 'running:healthy', created: { image: 'postgres:18-alpine', is_public: false, instant_deploy: false } });
    expect(database!.files).toMatchObject([{ mount_path: '/docker-entrypoint-initdb.d/clientsearch-tls.sh', fs_path: 'clientsearch-tls.sh' }]);

    const query = { sslmode: 'verify-full', sslrootcert: '/etc/ssl/certs/clientsearch-db.crt' };
    expect(web.deployed).toHaveLength(1);
    const { options, variables } = web.deployed[0]!;
    expect(options).toBe(FIRST_START);
    expect(partsOf(variables.DATABASE_SETUP_URL)).toEqual({ username: 'postgres', password: 'superuserPassword1', hostname: database!.uuid, port: '5432', pathname: '/postgres', query });
    expect(partsOf(variables.MIGRATION_DATABASE_URL)).toEqual({ username: 'clientsearch_owner', password: expect.stringMatching(/^[0-9a-f]{64}$/), hostname: database!.uuid, port: '5432', pathname: '/clientsearch', query });
    expect(partsOf(variables.DATABASE_URL)).toEqual({ username: 'clientsearch_app', password: expect.stringMatching(/^[0-9a-f]{64}$/), hostname: database!.uuid, port: '5432', pathname: '/clientsearch', query });
    expect(partsOf(variables.DATABASE_URL).password).not.toBe(partsOf(variables.MIGRATION_DATABASE_URL).password);
    for (const key of ['DATABASE_SETUP_URL', 'MIGRATION_DATABASE_URL', 'DATABASE_URL']) expect(databaseUrl.safeParse(variables[key]).success, key).toBe(true);

    expect(web).toMatchObject({ custom_docker_run_options: WEB_START, include_source_commit_in_build: true, fqdn: 'https://app.clientsearch.example', status: 'running:healthy' });
    expect(web.envs.filter(entry => entry.key === 'DATABASE_SETUP_URL')).toEqual([]);
    expect(web.envs.filter(entry => /DATABASE/.test(entry.key) && !entry.is_preview).map(entry => entry.is_buildtime)).toEqual([false, false]);
    const certificate = certificateIn(database!.files[0]!.content!);
    expect(web.files).toMatchObject([{ mount_path: query.sslrootcert, content: certificate }]);

    expect(coolify.applications).toHaveLength(2);
    expect(worker()).toMatchObject({ custom_docker_run_options: WORKER_START, fqdn: null, status: 'running:healthy', files: [{ mount_path: query.sslrootcert, content: certificate }] });
    expect(worker().deployed).toHaveLength(1);
    expect(worker().deployed[0]).toMatchObject({ options: WORKER_START, variables: { DATABASE_URL: variables.DATABASE_URL, MIGRATION_DATABASE_URL: variables.MIGRATION_DATABASE_URL, SMTP_URL: 'smtps://mail.example' } });
    expect(worker().deployed[0]!.variables).not.toHaveProperty('DATABASE_SETUP_URL');

    for (const value of [variables.DATABASE_URL, variables.MIGRATION_DATABASE_URL, variables.DATABASE_SETUP_URL]) expect(logs.raw()).not.toContain(partsOf(value).password);
    expect(logs.lines().filter(line => line.level === 30).map(line => line.msg)).toEqual(['Database created', 'Database given its certificate', 'Running and healthy', 'Deployment started', 'Running and healthy', 'Connected to the database', 'Worker created', 'Deployment started', 'Running and healthy']);
  });

  it('changes nothing when run again, so the database, its data and its passwords stay', async () => {
    coolify.addApplication();
    await run();
    const before = structuredClone(coolify.applications);
    coolify.changes.length = 0;
    const logs = await run();
    expect(coolify.changes).toEqual([]);
    expect(coolify.applications).toEqual(before);
    expect(coolify.databases[0]!.starts).toBe(1);
    expect(logs.lines().filter(line => line.level === 30).map(line => line.msg)).toEqual(['Running and healthy', 'Already connected to the database', 'Already running']);
  });

  it('finishes what a run that failed at any step left undone, with one database and one worker', async () => {
    const web = coolify.addApplication({}, { DATABASE_URL: LOCAL });
    await run();
    const steps = coolify.changes.map(change => new RegExp(`^${change.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '[^/]+')}$`));
    expect(steps.length).toBeGreaterThan(10);
    for (const [index, step] of steps.entries()) {
      coolify.applications.splice(0, coolify.applications.length);
      coolify.databases.splice(0, coolify.databases.length);
      const fresh = coolify.addApplication({ ...web, envs: [], files: [], deployed: [], status: 'exited:unhealthy', custom_docker_run_options: null });
      coolify.failOnce = step;
      await expect(run(), `step ${index}`).rejects.toThrow(/answered 500$/);
      await run();
      expect(coolify.databases, `step ${index}`).toHaveLength(1);
      expect(coolify.databases[0]!.starts, `step ${index}`).toBe(1);
      expect(coolify.applications, `step ${index}`).toHaveLength(2);
      expect(fresh, `step ${index}`).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WEB_START });
      expect(fresh.envs.some(entry => entry.key === 'DATABASE_SETUP_URL'), `step ${index}`).toBe(false);
      expect(worker(), `step ${index}`).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WORKER_START });
      for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL']) expect(valueOn(worker(), key), `step ${index}`).toBe(valueOn(fresh, key));
      expect(worker().deployed.at(-1)!.variables.DATABASE_URL, `step ${index}`).toBe(valueOn(fresh, 'DATABASE_URL'));
    }
  });

  it('uses the worker that is there, whatever its name, and gives it the connection', async () => {
    coolify.addApplication();
    const own = coolify.addApplication({ name: 'my-worker', custom_docker_run_options: '--entrypoint "node build/cli/worker.js"' }, { DATABASE_URL: LOCAL });
    await run();
    expect(coolify.applications).toHaveLength(2);
    expect(own).toMatchObject({ custom_docker_run_options: WORKER_START, status: 'running:healthy' });
    expect(valueOn(own, 'DATABASE_URL')).toBe(valueOn(coolify.applications[0]!, 'DATABASE_URL'));
  });

  it('starts the worker again when it stopped', async () => {
    coolify.addApplication();
    await run();
    worker().status = 'exited:unhealthy';
    await run();
    expect(worker()).toMatchObject({ status: 'running:healthy' });
    expect(worker().deployed).toHaveLength(2);
    expect(coolify.applications[0]!.deployed).toHaveLength(1);
  });

  it('starts a stopped database without making another', async () => {
    coolify.addApplication();
    await run();
    coolify.databases[0]!.status = 'exited:unhealthy';
    await run();
    expect(coolify.databases).toMatchObject([{ starts: 2, status: 'running:healthy' }]);
    expect(coolify.databases[0]!.files).toHaveLength(1);
  });

  it('leaves other applications, and databases of other environments, alone', async () => {
    coolify.addApplication();
    const other = coolify.addApplication({ git_repository: 'example/other', name: 'other' });
    const elsewhere = coolify.addDatabase({ environment_id: 6 });
    const named = coolify.addDatabase({ name: 'orders' });
    await run();
    expect(coolify.databases).toHaveLength(3);
    expect([elsewhere, named]).toMatchObject([{ starts: 0, files: [] }, { starts: 0, files: [] }]);
    expect(other).toMatchObject({ deployed: [], files: [], envs: [] });
  });

  describe('stops before it changes anything', () => {
    const refusals: [string, () => void, RegExp][] = [
      ['when the app is not in Coolify yet', () => coolify.addApplication({ git_repository: 'example/other' }), /^Coolify has no application built from example\/client-search\. Add it first/],
      ['when two web servers are built from the repository', () => ['one', 'two'].forEach(name => coolify.addApplication({ name, uuid: `uuid-${name}` })), /^Coolify has 2 web servers built from example\/client-search: one \(uuid-one\), two \(uuid-two\)\. Delete the ones/],
      ['when the web server has another build pack', () => coolify.addApplication({ build_pack: 'nixpacks' }), /^client-search uses the nixpacks build pack/],
      ['when the web server has Docker options of its own', () => coolify.addApplication({ custom_docker_run_options: '--entrypoint "sh" --cap-add NET_ADMIN' }), /would overwrite: --entrypoint "sh" --cap-add NET_ADMIN$/],
      ['when options come before the start command', () => coolify.addApplication({ custom_docker_run_options: '--init --entrypoint "sh"' }), /would overwrite: --init --entrypoint "sh"$/],
      ['when the app already uses a database elsewhere', () => coolify.addApplication({}, { DATABASE_URL: 'postgres://app:hunter2@db.example/clientsearch' }), /^DATABASE_URL of the web server already points to db\.example\. Delete the variable/],
      ['when migrations go to a database elsewhere', () => coolify.addApplication({}, { MIGRATION_DATABASE_URL: 'postgres://app:hunter2@db.example/clientsearch' }), /^MIGRATION_DATABASE_URL of the web server already points to db\.example\./],
      ['when the connection is not a URL', () => coolify.addApplication({}, { DATABASE_URL: 'hunter2' }), /^DATABASE_URL of the web server already points to something that is not a URL\./],
      ['when Coolify hides the connection', () => coolify.addApplication({}, { DATABASE_URL: null }), /^Coolify does not show the value of DATABASE_URL\. Give the token the read:sensitive permission/],
      ['when no project of the team holds the app', () => coolify.addApplication({ environment_id: 99 }), /^No project of this Coolify team holds client-search$/],
      [
        'when a running database of that name is someone else’s',
        () => {
          coolify.addApplication();
          coolify.addDatabase({ status: 'running:healthy' });
        },
        /^The database clientsearch-db was not made by this setup/
      ]
    ];
    it.each(refusals)('%s', async (_when, prepare, message) => {
      prepare();
      const failure = await run().then(
        () => undefined,
        (err: unknown) => err as Error
      );
      expect(failure?.message).toMatch(message);
      expect(failure?.message).not.toContain('hunter2');
      expect(coolify.changes).toEqual([]);
    });
  });

  it('accepts an empty connection, one to localhost, and a start command of its own', async () => {
    const web = coolify.addApplication({ custom_docker_run_options: '--entrypoint "sh -c \'node build/cli/serve.js\'"' }, { DATABASE_URL: '', MIGRATION_DATABASE_URL: 'postgres://o:p@localhost/clientsearch' });
    await run();
    expect(web).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WEB_START });
  });

  it('fails when a deployment fails, saying how it ended, and does not add the worker', async () => {
    coolify.addApplication();
    coolify.deploymentsEnd = 'failed';
    await expect(run()).rejects.toThrow('The deployment of client-search ended as failed. Look at its log in Coolify, then run this again');
    expect(coolify.applications).toHaveLength(1);
  });

  it('gives up when what it started never gets healthy, after looking as often as it was told', async () => {
    coolify.addApplication();
    coolify.startsAs = 'running:unhealthy';
    await expect(run(4)).rejects.toThrow('Gave up waiting for clientsearch-db to be healthy. Look at its log in Coolify, then run this again');
  });

  it('refuses a certificate file that is not the database’s', async () => {
    coolify.addApplication({ files: [{ mount_path: '/etc/ssl/certs/clientsearch-db.crt', content: 'another' }] });
    await expect(run()).rejects.toThrow(/^The file at \/etc\/ssl\/certs\/clientsearch-db\.crt of application .+ is not the certificate of clientsearch-db\./);
  });
});

describe('the start commands', () => {
  it('make the roles first, migrate before the server starts, and keep the owner and superuser away from it', () => {
    const inside = (steps: string) => `--entrypoint "sh -c '${steps}'"`;
    const forget = 'unset MIGRATION_DATABASE_URL DATABASE_SETUP_URL';
    expect(FIRST_START).toBe(inside(`node build/cli/setup-database.js && node build/cli/migrate.js && ${forget} && exec node build/cli/serve.js`));
    expect(WEB_START).toBe(inside(`node build/cli/migrate.js && ${forget} && exec node build/cli/serve.js`));
    expect(WORKER_START).toBe(inside(`node build/cli/migrate.js && ${forget} && exec node build/cli/worker.js`));
  });
});

describe('buildsFrom', () => {
  const part = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
  it('knows a repository however Coolify reaches it, in any letter case, and no other', () => {
    fc.assert(
      fc.property(part, part, part, (owner, name, other) => {
        const repository = `${owner}/${name}`;
        for (const form of [repository, `https://github.com/${repository}`, `https://github.com/${repository}.git`, `https://github.com/${repository}/`, `git@github.com:${repository}.git`]) {
          expect(buildsFrom(form, repository)).toBe(true);
          expect(buildsFrom(form.toUpperCase(), repository)).toBe(true);
          expect(buildsFrom(form, repository.toUpperCase())).toBe(true);
          expect(buildsFrom(form, `x${repository}`)).toBe(false);
          expect(buildsFrom(form, `${repository}${other}`)).toBe(false);
          expect(buildsFrom(`${form.replace(/(\.git)?\/?$/, '')}-${other}`, repository)).toBe(false);
        }
        expect(buildsFrom(`x${repository}`, repository)).toBe(false);
      })
    );
  });
});
