import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from './db/client.js';
import { queries, queryRuns, settingsReports } from './db/schema.js';
import { DEPLOYMENT_MODES, PROVIDER_IDS, PROVIDERS, type DeploymentMode, type ProviderId } from './providers/registry.js';

/** Settings the server starts without. What they turn on stays off while one is missing or wrong. */
export interface SettingGroup {
  name: string;
  turnsOn: string;
  /** The environment variables. The first one is needed for the group to be on. */
  variables: readonly string[];
  /** Whether either all of them are set or none. */
  together: boolean;
  /** Why a self-hosted server takes none of them; null when it does. */
  hostedOnly: string | null;
}

const PROVIDER_GROUPS: readonly SettingGroup[] = PROVIDER_IDS.map(id => ({
  name: PROVIDERS[id].name,
  turnsOn: PROVIDERS[id].unlocks,
  variables: PROVIDERS[id].fields.map(field => field.env),
  together: true,
  hostedOnly: 'is read only on the hosted service; on a self-hosted server, save keys under Settings, Provider keys'
}));
const STRIPE = 'Stripe';
const stripeGroup = (variables: readonly string[]): SettingGroup => ({ name: STRIPE, turnsOn: 'Selling the plans, and the credits that searches take', variables, together: true, hostedOnly: 'is read only on the hosted service; a self-hosted server sells nothing' });

/** What the web server can start without. */
export const WEB_GROUPS: readonly SettingGroup[] = [
  ...PROVIDER_GROUPS,
  stripeGroup(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']),
  { name: 'Android app', turnsOn: 'The Android app and its download', variables: ['ANDROID_CERT_SHA256', 'ANDROID_APP_URL'], together: false, hostedOnly: null }
];
/** What the worker can start without. */
export const WORKER_GROUPS: readonly SettingGroup[] = [...PROVIDER_GROUPS, stripeGroup(['STRIPE_SECRET_KEY'])];

const groupReport = z.strictObject({
  name: z.string(),
  turnsOn: z.string(),
  on: z.boolean(),
  settings: z.array(z.strictObject({ name: z.string(), state: z.enum(['set', 'missing', 'wrong']), problem: z.string().nullable() }))
});
/** How a group's settings are: which are set, missing or wrong and why, but never a value. */
export type GroupReport = z.infer<typeof groupReport>;

/** Whether a group's settings turn it on: its first one is set, and none is wrong. */
const worksWith = (settings: GroupReport['settings']) => settings[0]?.state === 'set' && settings.every(({ problem }) => problem === null);

/** How each group is, given the settings that have a value and what is wrong by setting. A self-hosted server's report leaves out what only the hosted service takes, unless it is set. */
export function reportOn(groups: readonly SettingGroup[], mode: unknown, filled: ReadonlySet<string>, problems: ReadonlyMap<string, string>): GroupReport[] {
  const takes = (group: SettingGroup) => mode === 'hosted' || group.hostedOnly === null;
  return groups
    .filter(group => takes(group) || group.variables.some(name => filled.has(name)))
    .map(({ name, turnsOn, variables }) => {
      const settings = variables.map(variable => {
        const problem = problems.get(variable) ?? null;
        if (!filled.has(variable)) return { name: variable, state: 'missing' as const, problem };
        return { name: variable, state: problem === null ? ('set' as const) : ('wrong' as const), problem };
      });
      return { name, turnsOn, on: worksWith(settings), settings };
    });
}

/** Logs each setting that keeps what it turns on off because it is wrong or lacks the one it goes with, and a hosted service left without Stripe. Missing provider keys are logged with the keys. */
export function logProblems(logger: Logger, groups: readonly GroupReport[]): void {
  const settings = groups.flatMap(group => group.settings.map(setting => ({ ...setting, off: group.name })));
  for (const { name, state, problem, off } of settings) {
    if (problem !== null) logger.error({ setting: name, state, problem, off }, 'A setting is wrong: what it turns on stays off until it is fixed');
  }
  const stripe = settings.filter(({ off }) => off === STRIPE);
  if (stripe.length > 0 && stripe.every(({ state }) => state === 'missing')) logger.warn({ settings: stripe.map(({ name }) => name) }, 'The hosted service sells nothing: Stripe’s settings are missing');
}

/** The process whose report is kept, since the web server cannot read the worker's environment. */
const WORKER = 'worker';

/** The worker's settings: whose keys it runs on, and how each group it can start without is. */
export interface WorkerReport {
  mode: DeploymentMode;
  groups: readonly GroupReport[];
}

/** Keeps the worker's report for the web server to show, in place of its last one. */
export async function saveWorkerSettings(db: Queryable, logger: Logger, { mode, groups }: WorkerReport, now: Date): Promise<void> {
  const kept = { mode, groups: [...groups], recordedAt: now };
  await db.insert(settingsReports).values({ process: WORKER, ...kept }).onConflictDoUpdate({ target: settingsReports.process, set: kept });
  logger.debug({ mode, off: groups.filter(group => !group.on).map(group => group.name) }, 'Worker settings recorded');
}

/** The worker's settings as it last started, or null when none has started yet. Throws, after logging, when they cannot be read. */
export async function workerSettings(db: Queryable, logger: Logger): Promise<(WorkerReport & { recordedAt: Date }) | null> {
  const [row] = await db.select({ mode: settingsReports.mode, groups: settingsReports.groups, recordedAt: settingsReports.recordedAt }).from(settingsReports).where(eq(settingsReports.process, WORKER));
  logger.debug({ recordedAt: row?.recordedAt ?? null }, 'Worker settings read');
  if (row === undefined) return null;
  const parsed = z.object({ mode: z.enum(DEPLOYMENT_MODES), groups: z.array(groupReport) }).safeParse(row);
  if (parsed.success) return { ...parsed.data, recordedAt: row.recordedAt };
  logger.error({ err: parsed.error }, 'The worker’s settings report does not have the shape this version reads');
  throw new Error('The worker’s settings report cannot be read', { cause: parsed.error });
}

/** What the web server and the worker do not agree on, which stops part of the work: the worker does it, on settings the web server only shows. */
export function mismatches(web: WorkerReport, worker: WorkerReport): string[] {
  if (web.mode !== worker.mode) return [`DEPLOYMENT_MODE: ${web.mode} for the web server, ${worker.mode} for the worker.`];
  return web.groups.flatMap(({ name, on }) => {
    const other = worker.groups.find(group => group.name === name);
    if (other === undefined || other.on === on) return [];
    return [`${name}: ${on ? 'on' : 'off'} for the web server, ${other.on ? 'on' : 'off'} for the worker.`];
  });
}

/** Whether a query's service runs on a key, as the free sources do not. */
const runsOnKey = (service: string): service is ProviderId => service in PROVIDERS;

/** The service that ended a run with an error, which names it first; null when something else did, whose words stay in the logs. */
function serviceBehind(provider: string, error: string): string | null {
  if (!runsOnKey(provider)) return null;
  if (error.startsWith('Claude ')) return PROVIDERS.anthropic.name;
  const { name } = PROVIDERS[provider];
  return error.startsWith(name) ? name : null;
}

/** How the last finished run of each provider on the app's own keys went: of the queries that belong to no workspace. */
const lastRuns = (db: Queryable) =>
  db
    .selectDistinctOn([queries.provider], { provider: queries.provider, status: queryRuns.status, error: queryRuns.error, at: queryRuns.finishedAt })
    .from(queryRuns)
    .innerJoin(queries, eq(queries.id, queryRuns.queryId))
    .where(and(isNull(queries.workspaceId), inArray(queryRuns.status, ['done', 'failed'])))
    .orderBy(queries.provider, desc(queryRuns.finishedAt));

/** The services that ended a provider's last run on the app's own keys with an error, with when and what they answered. */
export async function failingServices(db: Queryable, logger: Logger): Promise<{ name: string; error: string; at: Date }[]> {
  const failing = new Map<string, { name: string; error: string; at: Date }>();
  for (const { provider, status, error, at } of await lastRuns(db)) {
    const name = status === 'failed' ? serviceBehind(provider, error ?? '') : null;
    if (name === null || at === null) continue;
    const known = failing.get(name);
    if (known === undefined || known.at < at) failing.set(name, { name, error: error ?? '', at });
  }
  logger.debug({ failing: [...failing.keys()] }, 'Last runs on the app’s keys read');
  return [...failing.values()];
}
