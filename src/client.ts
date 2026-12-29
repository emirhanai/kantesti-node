import { checkTimeout, Core } from './core.js';
import { KantestiError } from './errors.js';
import {
  Account,
  BloodAge,
  BloodTests,
  BodyMaps,
  Comparisons,
  Dna,
  FamilyHealth,
  Jobs,
  Nutrition,
  Trends,
} from './resources.js';
import { defaultFetch, isBrowser, type Fetch } from './transport.js';

export interface ClientOptions {
  /** Your API key. Defaults to the `KANTESTI_API_KEY` environment variable. */
  apiKey?: string | undefined;
  /** Send every analysis to the sandbox. It returns sample data and is free. */
  sandbox?: boolean | undefined;
  /** Ask the API to delete each result as soon as it was delivered. */
  zeroRetention?: boolean | undefined;
  /** Milliseconds to wait for an analysis to finish. Defaults to 900000 (15 minutes). */
  timeout?: number | undefined;
  /** How often a failed request is repeated when that is safe. Defaults to 2. */
  maxRetries?: number | undefined;
  /** Address of the API. */
  baseURL?: string | undefined;
  /** Your own `fetch`, for example with a proxy. Its time limits apply besides `timeout`. */
  fetch?: Fetch | undefined;
  /** Allow use in a browser, where every visitor can read the API key. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

function readEnv(name: string): string | undefined {
  const { process, Deno } = globalThis as any;
  return process?.env?.[name] ?? Deno?.env?.get?.(name);
}

function checkKey(apiKey: string | undefined): string {
  const key = (apiKey ?? readEnv('KANTESTI_API_KEY') ?? '').trim();
  if (!key) {
    throw new KantestiError(
      'No API key. Pass apiKey or set the KANTESTI_API_KEY environment variable.',
    );
  }
  if (!/^kt_[\x21-\x7e]+$/.test(key)) {
    throw new KantestiError("The API key is not valid. Kantesti API keys start with 'kt_'.");
  }
  return key;
}

function checkURL(baseURL: string): string {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new KantestiError('baseURL is not a valid URL.');
  }
  if (url.username || url.password) throw new KantestiError('baseURL must not contain a login.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new KantestiError('baseURL must use https.');
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/** Client for the Kantesti API. */
export class Kantesti {
  readonly baseURL: string;
  readonly sandbox: boolean;
  readonly zeroRetention: boolean;
  readonly timeout: number;
  readonly maxRetries: number;

  readonly bloodTests: BloodTests;
  readonly trends: Trends;
  readonly comparisons: Comparisons;
  readonly nutrition: Nutrition;
  readonly familyHealth: FamilyHealth;
  readonly bodyMaps: BodyMaps;
  readonly bloodAge: BloodAge;
  readonly dna: Dna;
  readonly jobs: Jobs;
  readonly account: Account;

  constructor(options: ClientOptions = {}) {
    if (isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new KantestiError(
        'In a browser every visitor can read the API key. Call the API from your server, ' +
          'or set dangerouslyAllowBrowser: true if you accept that.',
      );
    }
    const apiKey = checkKey(options.apiKey);
    this.baseURL = checkURL(options.baseURL || 'https://api.kantesti.net');
    this.sandbox = options.sandbox ?? false;
    this.zeroRetention = options.zeroRetention ?? false;
    this.timeout = checkTimeout(options.timeout ?? 900_000);
    this.maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0) {
      throw new KantestiError('maxRetries must be 0 or more.');
    }
    const { baseURL, sandbox, zeroRetention, timeout, maxRetries } = this;
    const core = new Core({
      apiKey,
      baseURL,
      sandbox,
      zeroRetention,
      timeout,
      maxRetries,
      fetch: options.fetch ?? defaultFetch(),
    });

    this.bloodTests = new BloodTests(core);
    this.trends = new Trends(core);
    this.comparisons = new Comparisons(core);
    this.nutrition = new Nutrition(core);
    this.familyHealth = new FamilyHealth(core);
    this.bodyMaps = new BodyMaps(core);
    this.bloodAge = new BloodAge(core);
    this.dna = new Dna(core);
    this.jobs = new Jobs(core);
    this.account = new Account(core);
  }
}
