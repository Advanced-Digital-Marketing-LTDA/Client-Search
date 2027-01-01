import { z } from 'zod';

/**
 * Where ClientSearch runs. On the hosted service the app's own provider keys run every search on credits, except for
 * lifetime workspaces, which use their own keys. A self-hosted server uses only the keys saved in its settings.
 */
export const DEPLOYMENT_MODES = ['hosted', 'self-hosted'] as const;
export type DeploymentMode = (typeof DEPLOYMENT_MODES)[number];

export interface ProviderField {
  /** The field's name in a saved key and in the settings form. */
  id: string;
  label: string;
  /** The environment variable holding the app's own value on the hosted service. */
  env: string;
}

export interface Provider {
  name: string;
  /** What the provider's key turns on, as the settings page says it. */
  unlocks: string;
  fields: readonly ProviderField[];
  /** Kept on the app's key for every hosted workspace, lifetime ones too; only a self-hosted server brings its own. */
  hostedAppOnly: boolean;
}

// Generic over the names, so each env variable stays a literal type and a misspelled one does not compile.
const apiKey = <const Env extends string>(env: Env) => ({ id: 'apiKey', label: 'API key', env }) as const satisfies ProviderField;
const search = <const Fields extends readonly ProviderField[]>(name: string, unlocks: string, fields: Fields) => ({ name, unlocks, fields, hostedAppOnly: false }) satisfies Provider;

/** Every service a key connects. A source turns on once its key is there. */
export const PROVIDERS = {
  perplexity: search('Perplexity', 'Main search runner, past-hour finds', [apiKey('PERPLEXITY_API_KEY')]),
  xai: search('xAI', 'X search', [apiKey('XAI_API_KEY')]),
  brightdata: search('Bright Data', 'Google results, past hour', [apiKey('BRIGHT_DATA_API_KEY'), { id: 'zone', label: 'SERP API zone name', env: 'BRIGHT_DATA_ZONE' }]),
  dataforseo: search('DataForSEO', 'Google results at volume', [
    { id: 'login', label: 'API login', env: 'DATAFORSEO_LOGIN' },
    { id: 'password', label: 'API password', env: 'DATAFORSEO_PASSWORD' }
  ]),
  gemini: search('Gemini', 'Broad finds from Google’s index', [apiKey('GEMINI_API_KEY')]),
  parallel: search('Parallel', 'Broad AI search', [apiKey('PARALLEL_API_KEY')]),
  youcom: search('You.com', 'Extra index', [apiKey('YOU_API_KEY')]),
  brave: search('Brave', 'Second index', [apiKey('BRAVE_API_KEY')]),
  tavily: search('Tavily', 'Second index', [apiKey('TAVILY_API_KEY')]),
  exa: search('Exa', 'Industry forums by path', [apiKey('EXA_API_KEY')]),
  apify: search('Apify', 'Whole Indeed ads, Reddit posts and Instagram posts, read by scrapers', [apiKey('APIFY_API_TOKEN')]),
  googlemaps: search('Google Maps', 'Map search', [apiKey('GOOGLE_MAPS_API_KEY')]),
  prismcrawl: search('PrismCrawl', 'Instagram and job search', [apiKey('PRISMCRAWL_API_KEY')]),
  anthropic: search('Anthropic (Claude)', 'Scoring and reply ideas', [apiKey('ANTHROPIC_API_KEY')]),
  telegram: { name: 'Telegram', unlocks: 'Telegram alerts', fields: [{ id: 'botToken', label: 'Bot token', env: 'TELEGRAM_BOT_TOKEN' }], hostedAppOnly: true }
} as const satisfies Record<string, Provider>;

export type ProviderId = keyof typeof PROVIDERS;
export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

/** A provider's values, by field id. */
export type Credentials = Readonly<Record<string, string>>;

export type KeySource = 'app' | 'workspace';

/** Whose key a workspace's calls to a provider use. */
export function keySourceFor(mode: DeploymentMode, lifetime: boolean, provider: ProviderId): KeySource {
  if (mode === 'self-hosted') return 'workspace';
  return lifetime && !PROVIDERS[provider].hostedAppOnly ? 'workspace' : 'app';
}

/** The hosted service's own keys, read from the environment variables each provider field names. */
export function appKeysOf(env: Readonly<Record<string, unknown>>): Partial<Record<ProviderId, Credentials>> {
  const keys: Partial<Record<ProviderId, Credentials>> = {};
  for (const id of PROVIDER_IDS) {
    const values = PROVIDERS[id].fields.map(field => [field.id, env[field.env]] as const);
    if (values.every(([, value]) => typeof value === 'string')) keys[id] = Object.fromEntries(values) as Credentials;
  }
  return keys;
}

/** Printable characters with no spaces, as a provider's dashboard shows a key, login or zone. */
export const CREDENTIAL_PATTERN = /^[\x21-\x7e]{1,500}$/;

/** One key, login or zone, as a provider's dashboard shows it. */
export const credentialValue = z.string().regex(CREDENTIAL_PATTERN, 'must be the value from the provider’s dashboard, with no spaces');
