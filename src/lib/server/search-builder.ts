import { fail, type ActionFailure } from '@sveltejs/kit';
import type { Logger } from 'pino';
import { z } from 'zod';
import { creditsTogether, monthlyEstimate, phrasesEachRun, queryCredits, routesFor, type EstimatedProvider, type QueryCredits } from '../search/estimate.js';
import { MINIMUM_LIMITS, minimumIn, minimumText, type Minimum } from '../search/budgets.js';
import { LANGUAGE_OPTIONS, type Language } from '../search/languages.js';
import { CHARGE_KINDS, DEFAULT_CHARGE_KIND, DEFAULT_OFFER_KIND, OFFER_KINDS, type ChargeKind, type OfferKind } from '../search/offers.js';
import { phrasesIn } from '../search/phrases.js';
import { MOST_SUBREDDITS, subredditIn } from '../search/subreddits.js';
import { platformName, SITE_GROUP_IDS, SITE_GROUPS, SITE_IDS, SITES, sitesIn, type SiteId } from '../search/sites.js';
import { EMAIL_FREQUENCIES, emailSchedule, HOURS, hourText, TIME_ZONES, WEEKDAYS, type EmailFrequency, type EmailSchedule } from './alerts/schedule.js';
import { emailScheduleOf } from './alerts/settings.js';
import { waitForCredits } from './billing/accounts.js';
import { clientsOf } from './clients.js';
import type { Queryable } from './db/client.js';
import { DEFAULT_MIN_SCORE } from './db/schema.js';
import { EXAMPLES_LIMIT, ratedExample } from './ai/score.js';
import type { FieldErrors } from './forms.js';
import { providerKeyStatus, type KeySettings } from './providers/keys.js';
import { PROVIDERS } from './providers/registry.js';
import { canRotate, CREDITS, FREE_SOURCES, FREQUENCIES, FREQUENCY_MS, LOOK_BACKS, mostRotating, runsARound, type Frequency, type LookBack, waitAfterEmpty } from './runner/plan.js';
import { DAY_MS, HOUR_MS } from './search/window.js';
import { AUDIENCE_LIMIT, buyerPhrase, keylessOf, MOST_PHRASES, OFFER_LIMIT, PAIN_POINT_LIMITS, painPoint, searchesOf, type SavedSearch, type ValidSearch } from './runner/searches.js';
import type { SearchProviderId } from './search/adapter.js';
import { ADAPTERS } from './search/run.js';
import { suggestedSubreddits } from './subreddits.js';
import { whyUnread } from './unread.js';
import { languageField, type OwnedWorkspace } from './workspaces.js';

export const FREQUENCY_LABELS: Record<Frequency, string> = { '15m': 'Every 15 minutes', '30m': 'Every 30 minutes', '1h': 'Every hour', '3h': 'Every 3 hours', '6h': 'Every 6 hours', '12h': 'Every 12 hours', '1d': 'Every day', '7d': 'Every week' };
/** How often a search can run, as the user picks it. */
export const SCHEDULES = FREQUENCIES.map(id => ({ id, label: FREQUENCY_LABELS[id], ms: FREQUENCY_MS[id] }));
/** How often each search emails its new finds, as its user picks it. */
export const EMAIL_LABELS: Record<EmailFrequency, string> = { ...FREQUENCY_LABELS, immediate: 'Immediately, one email per find' };

/** The units a wait between runs is told in, longest first: every wait is a whole number of minutes. */
const WAIT_UNITS = [['day', DAY_MS], ['hour', HOUR_MS], ['minute', 60_000]] as const;

/** How long a search that found nothing waits between runs, such as "4 hours", or null while it runs at its chosen frequency. */
export function slowedText({ frequency, emptyRuns, ...search }: Pick<SavedSearch, 'frequency' | 'emptyRuns' | 'rotates' | 'phrases'>): string | null {
  if (emptyRuns === null) return null;
  const wait = waitAfterEmpty(frequency, emptyRuns, runsARound(search));
  if (wait === FREQUENCY_MS[frequency]) return null;
  const [unit, ms] = WAIT_UNITS.find(([, ms]) => wait % ms === 0)!;
  return new Intl.NumberFormat('en', { style: 'unit', unit, unitDisplay: 'long' }).format(wait / ms);
}

/** When a search emails its new finds, as part of a sentence, or null when it emails none. */
export function emailText(search: Pick<SavedSearch, 'emailFrequency' | 'emailHour' | 'emailWeekday' | 'emailTimeZone'>): string | null {
  const schedule = emailScheduleOf(search);
  if (schedule === null) return null;
  if (schedule.frequency === 'immediate') return 'immediately';
  const every = FREQUENCY_LABELS[schedule.frequency].toLowerCase();
  if (!('hour' in schedule)) return every;
  return `every ${'weekday' in schedule ? WEEKDAYS[schedule.weekday] : 'day'} at ${hourText(schedule)}`;
}

const LOOK_BACK_LABELS: Record<LookBack, string> = { '1h': 'Last hour', '6h': 'Last 6 hours', '24h': 'Last 24 hours', '3d': 'Last 3 days', '7d': 'Last 7 days', '30d': 'Last 30 days' };

const OFFER_LABELS: Record<OfferKind, string> = { service: 'A service people hire you for', product: 'A product people buy' };
const CHARGE_LABELS: Record<ChargeKind, string> = { job: 'For each job or sale', monthly: 'Every month', free_build: 'Every month, with the build free' };

const PROVIDER_IDS = Object.keys(ADAPTERS) as [SearchProviderId, ...SearchProviderId[]];

/** The builder's fields as they are typed: lists of phrases with one on each line. */
export interface SearchValues {
  name: string;
  language: string;
  sells: string;
  offer: string;
  audience: string;
  painPoints: string;
  charges: string;
  /** One on each line, such as "$50 per design" or "R$250 por design". */
  minBudgets: string;
  phrases: string;
  rotates: boolean;
  exclusions: string;
  sites: string[];
  /** One on each line, such as r/localseo. */
  subreddits: string;
  providers: string[];
  lookBack: string;
  frequency: string;
  minScore: string;
  /** Empty when it emails no finds. The hour, day and time zone count only for a daily or weekly email. */
  emailFrequency: string;
  emailHour: string;
  emailWeekday: string;
  emailTimeZone: string;
  notify: boolean;
  /** The id of the client it is for, or empty. What it emails and notifies then counts for nothing. */
  client: string;
  /** The finds of its previews the user marked relevant or not, as JSON. */
  examples: string;
}

const lines = (values: readonly string[]) => values.join('\n');

/** What the hour, day and time zone show until the user picks others: Monday at 9; the page fills in the time zone of its browser. */
const NO_EMAIL = { emailFrequency: '', emailHour: '9', emailWeekday: '1', emailTimeZone: '' };

/** A new search before its user changes anything: the workspace's language, a week of look-back, one run a day, on the first provider that is on, and on the sites it searches when it searches only some, or else on every platform but the open web. With no provider on it has the free platforms alone. */
const blankSearch = (language: Language, providers: readonly { id: string; on: boolean; sites: readonly SiteId[] | null }[]): SearchValues => {
  const first = providers.find(provider => provider.on);
  return {
    name: '',
    language,
    sells: DEFAULT_OFFER_KIND,
    offer: '',
    audience: '',
    painPoints: '',
    charges: DEFAULT_CHARGE_KIND,
    minBudgets: '',
    phrases: '',
    rotates: false,
    exclusions: '',
    sites: first ? [...(first.sites ?? SITE_IDS.filter(id => id !== 'web'))] : [],
    subreddits: '',
    providers: first ? [first.id] : [],
    lookBack: '7d',
    frequency: '1d',
    minScore: String(DEFAULT_MIN_SCORE),
    ...NO_EMAIL,
    notify: true,
    client: '',
    examples: '[]'
  };
};

/** A saved search as the builder's fields. */
const savedValues = (search: SavedSearch): SearchValues => ({
  name: search.name,
  language: search.language,
  sells: search.sells,
  offer: search.offer ?? '',
  audience: search.audience ?? '',
  painPoints: lines(search.painPoints ?? []),
  charges: search.charges,
  minBudgets: lines((search.minBudgets ?? []).map(minimumText)),
  phrases: lines(search.phrases),
  rotates: search.rotates === true,
  exclusions: lines(search.exclusions),
  sites: [...new Set(search.routes.flatMap(route => route.sites))],
  subreddits: lines((search.subreddits ?? []).map(name => `r/${name}`)),
  providers: search.routes.map(route => route.provider),
  lookBack: search.lookBack,
  frequency: search.frequency,
  minScore: String(search.minScore ?? DEFAULT_MIN_SCORE),
  emailFrequency: search.emailFrequency ?? NO_EMAIL.emailFrequency,
  emailHour: String(search.emailHour ?? NO_EMAIL.emailHour),
  emailWeekday: String(search.emailWeekday ?? NO_EMAIL.emailWeekday),
  emailTimeZone: search.emailTimeZone ?? NO_EMAIL.emailTimeZone,
  notify: search.notifySince !== null,
  client: search.clientId ?? '',
  examples: JSON.stringify(search.examples ?? [])
});

const estimated = (id: SearchProviderId): EstimatedProvider & { id: SearchProviderId } => ({ id, sitesPerCall: ADAPTERS[id].sitesPerCall, paths: ADAPTERS[id].paths, sites: ADAPTERS[id].sites, ...CREDITS[id] });
/** Every paid engine, with what it takes and what it is called. */
export const ENGINES = PROVIDER_IDS.map(id => ({ ...estimated(id), name: PROVIDERS[id].name, unlocks: PROVIDERS[id].unlocks }));

/** What of a saved search its paid searches are counted from. */
type Counted = Pick<SavedSearch, 'id' | 'language' | 'phrases' | 'rotates' | 'exclusions' | 'routes' | 'subreddits' | 'frequency'>;
const rotatingId = ({ id, rotates }: Pick<Counted, 'id' | 'rotates'>) => (rotates ? id : null);

/** The credits saved searches are estimated to take in a month together, those of each query they ask, and the most any of them takes for each X post it reads, which are not in `credits`. */
export function creditsOf(saved: readonly Counted[]): { credits: number; perPost: number; queries: QueryCredits } {
  // Each engine on its own, since a search may look on other platforms with each.
  const estimates = saved.flatMap(({ id, rotates, language, phrases, exclusions, routes, subreddits, frequency }) =>
    routes.map(({ provider, sites }) => {
      const search = { everyMs: FREQUENCY_MS[frequency], providers: [estimated(provider)], sites, subreddits: subreddits ?? [] };
      return { queries: queryCredits({ ...search, language, phrases, exclusions, rotating: rotatingId({ id, rotates }) }), perPost: monthlyEstimate({ ...search, phrases: phrasesEachRun(phrases.length, rotates === true) }).perPost };
    })
  );
  const queries: QueryCredits = Object.assign({}, ...estimates.map(each => each.queries));
  return { credits: creditsTogether(queries), perPost: Math.max(0, ...estimates.map(each => each.perPost)), queries };
}

/** The searches saved ones are estimated to send each engine in a month together, with a query they share counted once. */
export function searchesOn(saved: readonly Counted[], engine: SearchProviderId): number {
  const queries = saved.flatMap(({ id, rotates, language, phrases, exclusions, routes, subreddits, frequency }) =>
    routes.filter(({ provider }) => provider === engine).map(({ sites }) => queryCredits({ language, phrases, exclusions, rotating: rotatingId({ id, rotates }), sites, subreddits: subreddits ?? [], everyMs: FREQUENCY_MS[frequency], providers: [{ ...estimated(engine), perCall: 1, perOpenCall: 1 }] }))
  );
  return creditsTogether(...queries);
}

/** Whether the workspace's searches run on the app's keys and take credits. */
export const takesCredits = (keys: KeySettings, workspace: OwnedWorkspace) => keys.mode === 'hosted' && !workspace.lifetime;

/** What keeps a workspace's searches from running: a lack of credits, or for each search the names of the keys it has none of. */
export async function waitsOf(db: Queryable, logger: Logger, keys: KeySettings, workspace: OwnedWorkspace) {
  if (takesCredits(keys, workspace)) return { wait: await waitForCredits(db, workspace.id), keylessFor: (): string[] => [] };
  // On a hosted plan the keys are the app's, which its user can do nothing about.
  const status = await providerKeyStatus(db, logger, keys, workspace.id);
  return { wait: 'none' as const, keylessFor: ({ routes }: Pick<SavedSearch, 'routes'>) => keylessOf(status, routes) };
}

/** The subreddits to suggest for a saved search. A new one has no finds to suggest any from. */
async function suggestedFor(db: Queryable, logger: Logger, workspaceId: string, search: { id: string } | undefined) {
  if (!search) return [];
  return (await suggestedSubreddits(db, logger, workspaceId)).get(search.id) ?? [];
}

/** What the builder shows for a new search, or for the saved one `searchId` names. A new one starts for the client `forClient` names. Null when the workspace has no such search or client. */
export async function builderFor(db: Queryable, logger: Logger, keys: KeySettings, workspace: OwnedWorkspace, searchId: string | null, forClient: string | null = null) {
  const saved = await searchesOf(db, logger, workspace.id);
  const clients = await clientsOf(db, logger, workspace.id);
  const search = saved.find(each => each.id === searchId);
  const missing = [[searchId, saved], [forClient, clients]] as const;
  if (missing.some(([asked, held]) => asked !== null && !held.some(({ id }) => id === asked))) {
    logger.info({ workspaceId: workspace.id, searchId, clientId: forClient }, 'Search builder not shown: the workspace has no such search or client');
    return null;
  }
  const status = await providerKeyStatus(db, logger, keys, workspace.id);
  const isOn = (id: string) => status.some(key => key.provider === id && key.on);
  const providers = ENGINES.map(engine => ({ ...engine, on: isOn(engine.id) }));
  const credits = takesCredits(keys, workspace);
  const others = saved.filter(each => each.id !== searchId && each.pausedAt === null);
  return {
    saved: search !== undefined,
    values: search ? savedValues(search) : { ...blankSearch(workspace.searchLanguage, providers), client: forClient ?? '' },
    clients: clients.map(({ id, name }) => ({ id, name })),
    providers,
    claudeOn: isOn('anthropic'),
    languages: LANGUAGE_OPTIONS,
    offerKinds: OFFER_KINDS.map(id => ({ id, label: OFFER_LABELS[id] })),
    chargeKinds: CHARGE_KINDS.map(id => ({ id, label: CHARGE_LABELS[id] })),
    /** The platforms every search reads, on every plan and with no key. */
    freePlatforms: FREE_SOURCES.map(platformName),
    siteGroups: SITE_GROUP_IDS.map(group => ({ name: SITE_GROUPS[group], sites: sitesIn(group).map(id => ({ id, name: SITES[id].name })) })),
    /** The subreddits its finds suggest it look in on their own. */
    suggestedSubreddits: await suggestedFor(db, logger, workspace.id, search),
    lookBacks: LOOK_BACKS.map(id => ({ id, label: LOOK_BACK_LABELS[id] })),
    frequencies: SCHEDULES,
    emailFrequencies: EMAIL_FREQUENCIES.map(id => ({ id, label: EMAIL_LABELS[id] })),
    hours: HOURS,
    weekdays: WEEKDAYS,
    timeZones: TIME_ZONES,
    mostPhrases: MOST_PHRASES,
    offerLimit: OFFER_LIMIT,
    audienceLimit: AUDIENCE_LIMIT,
    takesCredits: credits,
    /** Whether the workspace can still preview: always on its own keys, and once on the app's. */
    canPreview: !credits || !workspace.previewed,
    mostMarks: EXAMPLES_LIMIT,
    /** What the workspace's other searches that are not paused are estimated to take. */
    others: creditsOf(credits ? others : [])
  };
}
export type Builder = NonNullable<Awaited<ReturnType<typeof builderFor>>>;

const BAD_MARKS = 'Your marks could not be read, so they were cleared. Mark the finds again.';

const atMost = (max: number, what: string) => ({ error: `Use at most ${max} ${what}.` });
const picked = <const Id extends string>(ids: readonly [Id, ...Id[]]) => z.array(z.enum(ids, 'Pick from the list.'));

/** The smallest budgets as they are typed, one on each line, adding an issue for the first line that is not right. */
const smallestBudgets = z
  .array(z.string())
  .max(MINIMUM_LIMITS.minimums, atMost(MINIMUM_LIMITS.minimums, 'budgets, one on each line'))
  .transform((list, context): Minimum[] => {
    const read: Minimum[] = [];
    for (const line of list) {
      const minimum = minimumIn(line);
      const again = read.some(({ unit }) => unit === minimum?.unit);
      if (minimum !== null && !again) {
        read.push(minimum);
        continue;
      }
      context.addIssue({ code: 'custom', message: again ? `“${line}” names a unit you gave above. Keep one amount for each.` : `Write “${line}” as an amount in $, R$ or € and its unit, such as $50 per design.` });
      return z.NEVER;
    }
    return read;
  });

/** The smallest budgets of fields whose budgets are right. */
export const minimumsIn = ({ minBudgets }: Pick<SearchValues, 'minBudgets'>) => smallestBudgets.parse(phrasesIn(minBudgets));

/** The subreddits as they are typed, one on each line, adding an issue for the first line that names none. */
const subredditList = z.array(z.string()).transform((list, context): string[] => {
  const names = list.map(subredditIn);
  const bad = names.indexOf(null);
  if (bad >= 0) context.addIssue({ code: 'custom', message: `“${list[bad]}” is not a subreddit. Write its name, such as r/localseo.` });
  const read = [...new Set(names.filter(name => name !== null))];
  if (read.length > MOST_SUBREDDITS) context.addIssue({ code: 'custom', message: atMost(MOST_SUBREDDITS, 'subreddits, one on each line').error });
  return read;
});

/** Marked finds as the page sends them. No one types them, so what does not fit is not theirs to put right. */
const markedFinds = z.string().transform((text, context) => {
  try {
    return z.array(ratedExample).max(EXAMPLES_LIMIT).parse(JSON.parse(text));
  } catch (err) {
    context.addIssue({ code: 'custom', message: BAD_MARKS, params: { reason: whyUnread(err) } });
    return z.NEVER;
  }
});

const EMAIL_ERRORS = { hour: ['emailHour', 'Pick an hour.'], weekday: ['emailWeekday', 'Pick a day.'], timeZone: ['emailTimeZone', 'Pick your time zone.'] } as const;
const wholeNumber = (text: string) => (/^\d+$/.test(text) ? Number(text) : undefined);

/** When the fields ask for emails of new finds, or null for never, adding an issue for each field that is not right. */
function emailIn(values: Pick<SearchValues, 'emailFrequency' | 'emailHour' | 'emailWeekday' | 'emailTimeZone'>, context: z.RefinementCtx): EmailSchedule | null {
  if (values.emailFrequency === '') return null;
  const parsed = emailSchedule.safeParse({ frequency: values.emailFrequency, hour: wholeNumber(values.emailHour), weekday: wholeNumber(values.emailWeekday), timeZone: values.emailTimeZone });
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    const [field, message] = EMAIL_ERRORS[issue.path[0] as keyof typeof EMAIL_ERRORS];
    context.addIssue({ code: 'custom', path: [field], message });
  }
  return z.NEVER;
}

/** What to do when platforms are picked without an engine, or engines without a platform, and the field to do it in. */
const ONE_SIDED = {
  providers: 'Pick at least one search engine for these platforms, or clear them to search only the free ones.',
  sites: 'Pick at least one platform for your search engines, or clear them to search only the free platforms.'
} as const;

/** Adds an issue when platforms are picked without an engine or the other way round. With neither picked, a search has the free platforms alone. */
function checkRoutes(sites: readonly SiteId[], routes: ValidSearch['routes'], context: z.RefinementCtx): void {
  if (sites.length > 0 && routes.length > 0) return checkPairing(sites, routes, context);
  if (sites.length === routes.length) return;
  const field = sites.length === 0 ? 'sites' : 'providers';
  context.addIssue({ code: 'custom', path: [field], message: ONE_SIDED[field] });
}

/** Adds an issue for a platform that no picked engine searches and for an engine left with no platform. */
function checkPairing(sites: readonly SiteId[], routes: ValidSearch['routes'], context: z.RefinementCtx): void {
  const unsearched = sites.filter(site => !routes.some(route => route.sites.includes(site)));
  if (unsearched.length > 0) context.addIssue({ code: 'custom', path: ['sites'], message: `None of your search engines searches ${unsearched.map(site => SITES[site].name).join(', ')}. Pick an engine that does, or clear ${unsearched.length === 1 ? 'it' : 'them'}.` });
  for (const { provider, sites: searched } of routes) {
    if (searched.length > 0) continue;
    const only = ADAPTERS[provider].sites?.map(site => SITES[site].name).join(', ');
    const { name } = PROVIDERS[provider];
    context.addIssue({ code: 'custom', path: ['providers'], message: only === undefined ? `${name} has no platform left to search. Pick another platform, or clear ${name}.` : `${name} searches only ${only}. Pick ${only}, or clear ${name}.` });
  }
}

const searchForm = z
  .object({
    name: z.string().trim().min(1, 'Name this search.').max(100, atMost(100, 'characters')),
    language: languageField,
    sells: z.enum(OFFER_KINDS, 'Pick a service or a product.'),
    offer: z.string().trim().min(1, 'Say what you sell and where.').max(OFFER_LIMIT, atMost(OFFER_LIMIT, 'characters')),
    audience: z.string().trim().min(1, 'Say whose posts count.').max(AUDIENCE_LIMIT, atMost(AUDIENCE_LIMIT, 'characters')),
    painPoints: z
      .array(z.string())
      .min(1, 'Write at least one pain point.')
      .max(PAIN_POINT_LIMITS.points, atMost(PAIN_POINT_LIMITS.points, 'pain points, one on each line'))
      .refine(list => list.every(point => painPoint.safeParse(point).success), `Keep each pain point to at most ${PAIN_POINT_LIMITS.characters} characters.`),
    charges: z.enum(CHARGE_KINDS, 'Pick how you charge.'),
    minBudgets: smallestBudgets,
    phrases: z
      .array(z.string())
      .min(1, 'Write at least one phrase a buyer would use.')
      .max(MOST_PHRASES, atMost(MOST_PHRASES, 'phrases, one on each line'))
      .superRefine((list, context) => {
        const bad = list.findIndex(phrase => !buyerPhrase.safeParse(phrase).success);
        if (bad >= 0) context.addIssue({ code: 'custom', message: `Phrase ${bad + 1} must hold a word and at most 500 characters.` });
      }),
    rotates: z.boolean(),
    exclusions: z
      .array(z.string())
      .max(20, atMost(20, 'phrases to leave out, one on each line'))
      .refine(list => list.every(phrase => phrase.length <= 100), 'Keep each phrase to leave out to at most 100 characters.'),
    sites: picked(SITE_IDS as [SiteId, ...SiteId[]]),
    subreddits: subredditList,
    providers: picked(PROVIDER_IDS),
    lookBack: z.enum(LOOK_BACKS, 'Pick how far back to look.'),
    frequency: z.enum(FREQUENCIES, 'Pick how often to search.'),
    minScore: z.string().trim().regex(/^(?:\d{1,2}|100)$/, 'Use a whole number from 0 to 100.'),
    emailFrequency: z.enum(['', ...EMAIL_FREQUENCIES], 'Pick how often to email you.'),
    emailHour: z.string(),
    emailWeekday: z.string(),
    emailTimeZone: z.string(),
    notify: z.boolean(),
    client: z.union([z.literal(''), z.uuid('Pick from the list.')]),
    examples: markedFinds
  })
  .transform(({ sites, providers, minScore, emailFrequency, emailHour, emailWeekday, emailTimeZone, notify, client, ...rest }, context): ValidSearch => {
    const clientId = client === '' ? null : client;
    const email = clientId !== null ? null : emailIn({ emailFrequency, emailHour, emailWeekday, emailTimeZone }, context);
    const routes = routesFor(providers.map(estimated), sites).map(({ provider, sites: searched }) => ({ provider: provider.id as SearchProviderId, sites: searched }));
    const { frequency, phrases, rotates } = rest;
    // The free platforms are asked for every phrase, so without an engine none has to wait for its turn.
    if (rotates && routes.length > 0 && !canRotate(frequency, phrases.length)) context.addIssue({ code: 'custom', path: ['rotates'], message: `Searching ${FREQUENCY_LABELS[frequency].toLowerCase()}, at most ${mostRotating(frequency)} phrases can rotate, so each is searched within 30 days. Use fewer phrases or search more often.` });
    if (rest.subreddits.length > 0 && !sites.includes('reddit')) context.addIssue({ code: 'custom', path: ['subreddits'], message: 'Pick Reddit to look in subreddits, or clear them.' });
    checkRoutes(sites, routes, context);
    return { ...rest, routes, minScore: Number(minScore), email, notify: notify && clientId === null, clientId };
  });

/** Reads the builder's fields as they were typed. A field that was not sent reads as empty. */
export function valuesIn(form: FormData): SearchValues {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const all = (name: string) => form.getAll(name).filter(value => typeof value === 'string');
  return { name: text('name'), language: text('language'), sells: text('sells'), offer: text('offer'), audience: text('audience'), painPoints: text('painPoints'), charges: text('charges'), minBudgets: text('minBudgets'), phrases: text('phrases'), rotates: form.has('rotates'), exclusions: text('exclusions'), sites: all('sites'), subreddits: text('subreddits'), providers: all('providers'), lookBack: text('lookBack'), frequency: text('frequency'), minScore: text('minScore'), emailFrequency: text('emailFrequency'), emailHour: text('emailHour'), emailWeekday: text('emailWeekday'), emailTimeZone: text('emailTimeZone'), notify: form.has('notify'), client: text('client'), examples: form.has('examples') ? text('examples') : '[]' };
}

export type BuilderFailure = ActionFailure<{ errors: FieldErrors; values: SearchValues }>;

/** A failure of the builder's form with one message, keeping what was typed. */
export const builderError = (status: number, field: string, message: string, values: SearchValues): BuilderFailure => fail(status, { errors: { [field]: message } as FieldErrors, values });

/** The search the fields describe, or a 400 failure that names each bad field and keeps what was typed. Marks that cannot be read are logged with why. */
export function searchIn(values: SearchValues, log: Logger): { ok: true; search: ValidSearch } | { ok: false; failure: BuilderFailure } {
  const parsed = searchForm.safeParse({ ...values, painPoints: phrasesIn(values.painPoints), minBudgets: phrasesIn(values.minBudgets), phrases: phrasesIn(values.phrases), exclusions: phrasesIn(values.exclusions), subreddits: phrasesIn(values.subreddits), sites: [...new Set(values.sites)], providers: [...new Set(values.providers)] });
  if (parsed.success) return { ok: true, search: parsed.data };
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    errors[String(issue.path[0])] ??= issue.message;
    if (issue.path[0] === 'examples' && issue.code === 'custom') log.warn({ reason: issue.params?.reason as unknown }, 'Marked finds could not be read');
  }
  // Marks that cannot be read are of no use to the page either.
  return { ok: false, failure: fail(400, { errors, values: errors.examples === undefined ? values : { ...values, examples: '[]' } }) };
}

/** Puts drafted phrases in the fields in place of what was there. */
export const withDraft = (values: SearchValues, draft: { phrases: readonly string[]; exclusions: readonly string[] }): SearchValues => ({ ...values, phrases: lines(draft.phrases), exclusions: lines(draft.exclusions) });

/** Puts drafted pain points in their field in place of what was there. */
export const withPainPoints = (values: SearchValues, painPoints: readonly string[]): SearchValues => ({ ...values, painPoints: lines(painPoints) });
