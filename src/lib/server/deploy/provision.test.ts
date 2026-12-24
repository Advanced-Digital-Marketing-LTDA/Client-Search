import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { databaseUrl } from '../env.js';
import { startCoolifyStandIn, TEST_TOKEN, type CoolifyStandIn, type TestApplication } from '../testing/coolify.js';
import { urlFor } from '../testing/global-setup.js';
import { captureLogs } from '../testing/log-capture.js';
import { coolifyAt } from './coolify.js';
import { certificateIn, tlsScript } from './database-tls.js';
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
const ELSEWHERE = urlFor('postgres://db:5432', 'app', 'hunter2hunter2', 'clientsearch');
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
    expect(partsOf(variables.DATABASE_SETUP_URL)).toEqual({ username: 'postgres', password: partsOf(database!.internal_db_url).password, hostname: database!.uuid, port: '5432', pathname: '/postgres', query });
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

  /** Runs the setup on a fresh Coolify whose answer to one change is a 500, then runs it again. Returns the web server and the connection the first run left it. */
  async function finishAfterFailing(index: number, step: string) {
    for (const list of [coolify.applications, coolify.databases, coolify.changes]) list.length = 0;
    const web = coolify.addApplication({}, { DATABASE_URL: LOCAL });
    coolify.failChange = index;
    await expect(run(), step).rejects.toThrow(/answered 500$/);
    const left = valueOn(web, 'DATABASE_URL');
    await run();
    return { web, left };
  }

  /** Expects an application that was last deployed with the connections the web server has now. */
  function expectConnected(app: TestApplication, web: TestApplication, step: string): void {
    expect(app.envs.some(entry => entry.key === 'DATABASE_SETUP_URL'), step).toBe(false);
    for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL']) {
      expect(valueOn(app, key), step).toBe(valueOn(web, key));
      expect(app.deployed.at(-1)!.variables[key], step).toBe(valueOn(web, key));
    }
  }

  it('finishes what a run that failed at any step left undone, with one database, one worker and the passwords it first made', async () => {
    coolify.addApplication({}, { DATABASE_URL: LOCAL });
    await run();
    const steps = [...coolify.changes];
    expect(steps.length).toBeGreaterThan(10);
    for (const [index, change] of steps.entries()) {
      const step = `${index}: ${change}`;
      const { web, left } = await finishAfterFailing(index, step);
      if (left !== LOCAL) expect(valueOn(web, 'DATABASE_URL'), step).toBe(left);
      expect(coolify.databases, step).toMatchObject([{ starts: 1, status: 'running:healthy' }]);
      expect(coolify.applications, step).toHaveLength(2);
      expect(web, step).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WEB_START });
      expect(worker(), step).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WORKER_START });
      expectConnected(web, web, step);
      expectConnected(worker(), web, step);
    }
    // Two runs for each step take over 5 s on Windows.
  }, 30_000);

  it('keeps the connection of the live app out of previews, which would migrate its database', async () => {
    const web = coolify.addApplication({}, { DATABASE_URL: LOCAL, SMTP_URL: 'smtps://mail.example' });
    await run();
    for (const app of [web, worker()]) expect(app.envs.filter(entry => entry.is_preview).map(entry => entry.key)).toEqual(['SMTP_URL']);
  });

  it('deploys a stopped web server again, with the passwords it had', async () => {
    const web = coolify.addApplication();
    await run();
    const [url, migrationUrl] = [valueOn(web, 'DATABASE_URL'), valueOn(web, 'MIGRATION_DATABASE_URL')];
    web.status = 'exited:unhealthy';
    await run();
    expect(web).toMatchObject({ status: 'running:healthy', custom_docker_run_options: WEB_START });
    expect(web.deployed).toHaveLength(2);
    expect([valueOn(web, 'DATABASE_URL'), valueOn(web, 'MIGRATION_DATABASE_URL')]).toEqual([url, migrationUrl]);
  });

  it('deploys an app again when its certificate had to be put back', async () => {
    const web = coolify.addApplication();
    await run();
    web.files.length = 0;
    worker().files.length = 0;
    await run();
    for (const app of [web, worker()]) {
      expect(app.files).toHaveLength(1);
      expect(app.deployed).toHaveLength(2);
    }
  });

  it('tries a worker again whose deployment failed while its old version kept running', async () => {
    coolify.addApplication();
    await run();
    const own = worker();
    own.envs.find(entry => entry.key === 'DATABASE_URL' && !entry.is_preview)!.value = LOCAL;
    coolify.deploymentsEnd = 'failed';
    await expect(run()).rejects.toThrow('The deployment of clientsearch-worker ended as failed');
    coolify.deploymentsEnd = 'finished';
    await run();
    expect(own.deployed).toHaveLength(3);
    expect(own.deployed[2]!.variables.DATABASE_URL).toBe(valueOn(coolify.applications[0]!, 'DATABASE_URL'));
    expect(own.status).toBe('running:healthy');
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
      ['when the app already uses a database elsewhere', () => coolify.addApplication({}, { DATABASE_URL: ELSEWHERE }), /^DATABASE_URL of client-search already points to db\. Delete the variable/],
      ['when migrations go to a database elsewhere', () => coolify.addApplication({}, { MIGRATION_DATABASE_URL: ELSEWHERE }), /^MIGRATION_DATABASE_URL of client-search already points to db\./],
      [
        'when the worker uses a database elsewhere',
        () => {
          coolify.addApplication();
          coolify.addApplication({ name: 'clientsearch-worker' }, { DATABASE_URL: ELSEWHERE });
        },
        /^DATABASE_URL of clientsearch-worker already points to db\./
      ],
      ['when the connection is not a URL', () => coolify.addApplication({}, { DATABASE_URL: 'hunter2' }), /^DATABASE_URL of client-search already points to something that is not a URL\./],
      ['when Coolify hides the connection', () => coolify.addApplication({}, { DATABASE_URL: null }), /^Coolify does not show the value of DATABASE_URL of client-search\. Give the token the read:sensitive permission/],
      ['when no project of the team holds the app', () => coolify.addApplication({ environment_id: 99 }), /^No project of this Coolify team holds client-search$/],
      [
        'when a running database of that name is someone else’s',
        () => {
          coolify.addApplication();
          coolify.addDatabase({ status: 'running:healthy' });
        },
        /^The database clientsearch-db was not made by this setup/
      ],
      [
        'when a stopped database of that name is someone else’s, which may hold data',
        () => {
          coolify.addApplication();
          coolify.addDatabase();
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
    expect(coolify.looks.filter(look => look === `GET /databases/${coolify.databases[0]!.uuid}`)).toHaveLength(4);
  });

  it.each([
    ['that is no certificate', 'another'],
    ['of another server', execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', '-', '-subj', '/CN=other', '-addext', 'subjectAltName=DNS:db9'], { encoding: 'utf8', stdio: 'pipe' }).replace(/^[^]*(?=-----BEGIN CERT)/, '')]
  ])('refuses a file %s in the place of the certificate, before it changes anything', async (_what, content) => {
    coolify.addApplication({ files: [{ uuid: 'f1', mount_path: '/etc/ssl/certs/clientsearch-db.crt', content }] });
    await expect(run()).rejects.toThrow(/^The file at \/etc\/ssl\/certs\/clientsearch-db\.crt of client-search is not the certificate of clientsearch-db\./);
    expect(coolify.changes).toEqual([]);
  });

  it('refuses a certificate that is not the one of the database there is', async () => {
    const web = coolify.addApplication();
    await run();
    web.files[0]!.content = certificateIn(await tlsScript('db1', captureLogs('provision').logger));
    await expect(run()).rejects.toThrow(/^The file at \/etc\/ssl\/certs\/clientsearch-db\.crt of client-search is not the certificate/);
  });

  it('starts over with a new database, certificate and passwords after the one it made was deleted, also when a step of that fails', async () => {
    const web = coolify.addApplication();
    await run();
    const [first] = coolify.databases;
    const old = valueOn(web, 'DATABASE_URL');
    for (const failing of [null, 0, 1, 2, 3, 4, 5, 6, 7]) {
      coolify.databases.length = 0;
      coolify.changes.length = 0;
      coolify.failChange = failing;
      if (failing !== null) await expect(run(), `${failing}`).rejects.toThrow(/answered 500$/);
      const logs = await run();
      if (failing === null) expect(logs.lines().map(line => line.msg)).toContain('Its database was deleted, so its connection goes too');
      const [made] = coolify.databases;
      expect(coolify.databases).toHaveLength(1);
      expect(coolify.applications).toHaveLength(2);
      for (const app of [web, worker()]) {
        expect(partsOf(app.deployed.at(-1)!.variables.DATABASE_URL).hostname, `${failing}`).toBe(made!.uuid);
        expect(app.files, `${failing}`).toMatchObject([{ content: certificateIn(made!.files[0]!.content!) }]);
        expect(app.status).toBe('running:healthy');
      }
    }
    expect(coolify.databases[0]!.uuid).not.toBe(first!.uuid);
    expect(partsOf(valueOn(web, 'DATABASE_URL')).password).not.toBe(partsOf(old).password);
  }, 30_000);

  it('does not start over when its database was only renamed, since that holds the data', async () => {
    coolify.addApplication();
    await run();
    coolify.databases[0]!.name = 'renamed';
    coolify.changes.length = 0;
    await expect(run()).rejects.toThrow(/^DATABASE_URL of client-search already points to /);
    expect(coolify.changes).toEqual([]);
  });

  it('refuses an id that would reach another address of the API', async () => {
    coolify.addApplication({ uuid: 'a/../b' });
    await expect(run()).rejects.toThrow('Coolify (GET /applications) answered with what does not fit: 0.uuid: invalid_format');
  });
});

describe('the start commands', () => {
  /** Runs the shell command of Docker options with a `node` that writes down each tool it is given and the connections it sees, and fails on `failing`. */
  function start(options: string, failing = ''): string[] {
    const folder = mkdtempSync(join(tmpdir(), 'cs-start-'));
    writeFileSync(join(folder, 'node'), '#!/bin/sh\necho "$1 ${DATABASE_SETUP_URL-} ${MIGRATION_DATABASE_URL-} ${DATABASE_URL-}" >> "$CALLS"\n[ "$1" != "$FAILING" ]\n', { mode: 0o755 });
    const calls = join(folder, 'calls');
    const command = /^--entrypoint "sh -c '([^'"]+)'"$/.exec(options)![1]!;
    spawnSync('sh', ['-c', command], { env: { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}`, CALLS: calls, FAILING: failing, DATABASE_SETUP_URL: 'setup', MIGRATION_DATABASE_URL: 'owner', DATABASE_URL: 'app' } });
    return readFileSync(calls, 'utf8').trim().split('\n');
  }
  const SETUP = 'build/cli/setup-database.js setup owner app';
  const MIGRATE = 'build/cli/migrate.js setup owner app';

  it('make the roles first, then migrate, and keep the owner and superuser away from what runs last', () => {
    expect(start(FIRST_START)).toEqual([SETUP, MIGRATE, 'build/cli/serve.js   app']);
    expect(start(WEB_START)).toEqual([MIGRATE, 'build/cli/serve.js   app']);
    expect(start(WORKER_START)).toEqual([MIGRATE, 'build/cli/worker.js   app']);
  });

  it('start nothing on a database that could not be set up or migrated', () => {
    expect(start(FIRST_START, 'build/cli/setup-database.js')).toEqual([SETUP]);
    for (const options of [WEB_START, WORKER_START]) expect(start(options, 'build/cli/migrate.js')).toEqual([MIGRATE]);
  });
});

describe('buildsFrom', () => {
  const part = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
  it('knows a repository however Coolify reaches it, in any letter case, and no other', async () => {
    await fc.assert(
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
        expect(buildsFrom(`https://github.com/${repository}.github.io`, `${repository}.github.io`)).toBe(true);
      })
    );
  });
});
