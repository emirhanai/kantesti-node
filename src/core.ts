import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  APIUserAbortError,
  JobFailedError,
  JobTimeoutError,
  KantestiError,
  parseRetryAfter,
  printable,
  RateLimitError,
  statusError,
} from './errors.js';
import { toForm, type FileInputs } from './files.js';
import { isBrowser, userAgent, type Answer, type Transport } from './transport.js';
import type { AnalyzeOptions, Job, RequestOptions, WaitOptions } from './types.js';

const READ_TIMEOUT = 60_000;
const MAX_RETRY_WAIT = 60_000;
/** The longest delay `setTimeout` can handle. */
const MAX_TIMER = 2 ** 31 - 1;
const DEFAULT_POLL_INTERVAL = 3_000;

/** Failures that happen before a connection exists, so nothing was sent. */
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export interface Settings {
  apiKey: string;
  baseURL: string;
  timeout: number;
  maxRetries: number;
  sandbox: boolean;
  zeroRetention: boolean;
  fetch: Transport;
}

export interface ApiRequest {
  method: 'GET' | 'POST';
  path: string;
  json?: unknown;
  fields?: Record<string, string>;
  files?: FileInputs;
  /** True when sending the request twice does no harm. */
  idempotent?: boolean;
  /** Time of `performance.now()` after which nothing is sent or waited for. */
  deadline?: number | undefined;
}

export function checkTimeout(timeout: number): number {
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new KantestiError('timeout must be a number of milliseconds above 0.');
  }
  return timeout;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Request headers that show no key when they are printed. */
class RequestHeaders {
  [name: string]: string;
}
for (const name of ['toJSON', Symbol.for('nodejs.util.inspect.custom')]) {
  Object.defineProperty(RequestHeaders.prototype, name, {
    value(this: RequestHeaders) {
      return { ...this, Authorization: '[hidden]' };
    },
  });
}

const isJobId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id);

function jobIdOf(job: string | Job): string {
  const id = typeof job === 'string' ? job : job.job_id;
  if (!isJobId(id)) {
    throw new KantestiError(`Not a job ID: ${JSON.stringify(id)}`);
  }
  return id;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new APIUserAbortError());
    const abort = () => {
      clearTimeout(timer);
      reject(new APIUserAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000) * (0.75 + Math.random() / 4);
}

/**
 * Milliseconds until the next attempt, or undefined when the answer is final.
 *
 * A request that starts an analysis is only repeated when the API turned it away
 * before any work was done: 429 with a Retry-After header.
 */
function retryDelay(request: ApiRequest, response: Answer, attempt: number): number | undefined {
  if (response.status === 429) {
    const wait = parseRetryAfter(response.headers);
    if (wait !== undefined) return wait <= MAX_RETRY_WAIT ? Math.max(wait, 100) : undefined;
    return request.idempotent ? backoff(attempt) : undefined;
  }
  return request.idempotent && response.status >= 500 ? backoff(attempt) : undefined;
}

function decode(response: Answer, text: string): any {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!response.ok) throw statusError(response.status, body, response);
  if (!isObject(body)) {
    throw new APIError(`The API sent an answer that is not a JSON object (HTTP ${response.status}).`);
  }
  return body;
}

/** The job in a 504 answer: the analysis goes on and its result can still be read. */
function runningJob(error: unknown): Job | undefined {
  if (!(error instanceof APIStatusError) || error.status !== 504) return undefined;
  const { body } = error;
  if (!isObject(body) || !isJobId(body['job_id'])) return undefined;
  return { ...body, job_id: body['job_id'], status: 'pending' };
}

function pollInterval(job: Job): number {
  const interval = Number(job.poll_interval_ms || DEFAULT_POLL_INTERVAL);
  return Math.min(Math.max(interval || DEFAULT_POLL_INTERVAL, 1_000), 15_000);
}

/** The report of a finished job; throws when the job failed. */
function jobResult(job: Job): any {
  const { result, error } = job;
  const wrapped = isObject(result) && 'response' in result;
  const status = wrapped ? Number(result['http_status']) || 200 : 200;
  const body = wrapped ? result['response'] : result;
  if (status >= 400) throw statusError(status, body);
  if (job.status === 'failed') {
    const code = typeof error?.code === 'string' ? printable(error.code) : undefined;
    const reason = typeof error === 'string' ? error : error?.message;
    throw new JobFailedError(
      printable(reason || 'The analysis failed.'),
      { status: 500, code, details: error?.details, body: job },
      job.job_id,
    );
  }
  if (!isObject(body)) throw new APIError('The job has no result.');
  return body;
}

/** True when the state of a job is unknown for now, and asking again may tell it. */
const isOutage = (error: unknown): error is APIError =>
  error instanceof APIConnectionError ||
  (error instanceof APIStatusError && (error.status === 429 || error.status >= 500));

/** Sends the requests. The settings are private, so that printing a client never shows the key. */
export class Core {
  readonly #settings: Settings;

  constructor(settings: Settings) {
    this.#settings = settings;
  }

  async request(
    request: ApiRequest,
    options: RequestOptions = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<any> {
    const { apiKey, baseURL, fetch, maxRetries } = this.#settings;
    const { signal } = options;
    const headers = Object.assign(new RequestHeaders(), {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      ...extraHeaders,
    });
    if (!isBrowser()) headers['User-Agent'] = userAgent();
    let body: Uint8Array | undefined;
    if (request.files !== undefined) {
      // Encoded once, so that the same bytes can be sent again.
      const form = new Response(await toForm(request.files, request.fields ?? {}));
      headers['Content-Type'] = form.headers.get('content-type') ?? '';
      body = new Uint8Array(await form.arrayBuffer());
    } else if (request.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = new TextEncoder().encode(JSON.stringify(request.json));
    }

    const { deadline = Infinity } = request;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new APIUserAbortError();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new APITimeoutError();
      const last = attempt >= maxRetries;
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      let timedOut = false;
      const expire = () => {
        timedOut = true;
        abort();
      };
      const limit = request.idempotent ? Math.min(READ_TIMEOUT, remaining) : remaining;
      const timer = limit <= MAX_TIMER ? setTimeout(expire, limit) : undefined;

      let response: Answer | undefined;
      let delay: number | undefined;
      try {
        response = await fetch(baseURL + request.path, {
          method: request.method,
          headers,
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
        const text = await response.text();
        delay = last ? undefined : retryDelay(request, response, attempt);
        if (delay === undefined || performance.now() + delay >= deadline) {
          return decode(response, text);
        }
      } catch (error: any) {
        if (error instanceof APIError) throw error;
        if (signal?.aborted) throw new APIUserAbortError();
        const code = String(error?.cause?.code ?? error?.code ?? '');
        const neverSent = !response && NEVER_CONNECTED.has(error?.cause?.code);
        delay = backoff(attempt);
        const late = performance.now() + delay >= deadline;
        if (last || late || !(request.idempotent || neverSent)) {
          if (timedOut || /TIMEOUT|ETIMEDOUT/.test(code)) {
            throw new APITimeoutError(undefined, { cause: error });
          }
          const reason = error?.cause?.message || code || error?.message || 'unknown';
          throw new APIConnectionError(`Connection error: ${reason}`, { cause: error });
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
      await sleep(delay, signal);
    }
  }

  /**
   * Run an analysis. The API answers with the report, or with a job when it takes longer:
   * then its result is read instead of starting a new analysis.
   */
  async analyze(request: ApiRequest, options: AnalyzeOptions = {}): Promise<any> {
    const settings = this.#settings;
    const { path } = request;
    const timeout = checkTimeout(options.timeout ?? settings.timeout);
    const deadline = performance.now() + timeout;
    if (settings.sandbox) {
      const suffix = path.endsWith('/family-health') ? '/sandbox/analyze' : '/sandbox';
      return this.request({ ...request, path: path + suffix, deadline }, options);
    }
    const headers: Record<string, string> = { 'X-Async': '1' };
    if (options.zeroRetention ?? settings.zeroRetention) headers['X-Zero-Retention'] = '1';
    let job: Job;
    try {
      const body = await this.request(
        { ...request, path: `${path}/analyze`, deadline },
        options,
        headers,
      );
      if (body.status !== 'pending') return body;
      if (!isJobId(body.job_id)) throw new APIError('The API sent no valid job ID.');
      job = body;
    } catch (error) {
      const running = runningJob(error);
      if (!running) throw error;
      job = running;
    }
    return this.#poll(job, deadline, timeout, options.signal);
  }

  async retrieve(job: string | Job, options?: RequestOptions, deadline?: number): Promise<Job> {
    const path = `/api/jobs/${jobIdOf(job)}`;
    return this.request({ method: 'GET', path, idempotent: true, deadline }, options);
  }

  async wait(job: string | Job, options: WaitOptions = {}): Promise<any> {
    const timeout = checkTimeout(options.timeout ?? this.#settings.timeout);
    return this.#poll(job, performance.now() + timeout, timeout, options.signal);
  }

  async #poll(
    job: string | Job,
    deadline: number,
    timeout: number,
    signal: AbortSignal | undefined,
  ): Promise<any> {
    const id = jobIdOf(job);
    const interval = typeof job === 'string' ? DEFAULT_POLL_INTERVAL : pollInterval(job);
    try {
      for (;;) {
        let delay = interval;
        let state: Job | undefined;
        try {
          state = await this.retrieve(id, { signal }, deadline);
        } catch (error) {
          if (!isOutage(error)) throw error;
          if (error instanceof RateLimitError) delay = Math.max(delay, error.retryAfter ?? 0);
        }
        if (state?.status === 'completed' || state?.status === 'failed') return jobResult(state);
        const remaining = deadline - performance.now();
        await sleep(Math.max(Math.min(delay, remaining), 0), signal);
        if (remaining <= delay) throw new JobTimeoutError(id, timeout);
      }
    } catch (error) {
      if (error instanceof APIError) error.jobId ??= id;
      throw error;
    }
  }
}
