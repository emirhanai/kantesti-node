/** Base class of every error this library throws. */
export class KantestiError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Something went wrong while talking to the API. */
export class APIError extends KantestiError {
  /** The job, when the error came up while waiting for one. */
  declare jobId?: string;
}

/** The API could not be reached. */
export class APIConnectionError extends APIError {
  constructor(message = 'Connection error.', options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** The API did not answer in time. */
export class APITimeoutError extends APIConnectionError {
  constructor(message = 'Request timed out.', options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** The request was cancelled through its `signal`. */
export class APIUserAbortError extends APIError {
  constructor(message = 'Request was aborted.') {
    super(message);
  }
}

export interface ErrorAnswer {
  status: number;
  code?: string | undefined;
  details?: unknown;
  body?: unknown;
}

/** The API answered with an error. */
export class APIStatusError extends APIError {
  /** HTTP status of the answer. */
  readonly status: number;
  /** Kantesti error code, for example `AUTH_1005`. */
  readonly code: string | undefined;
  /** Further details, when the API sends any. */
  readonly details: unknown;
  /** The decoded answer. */
  readonly body: unknown;

  constructor(message: string, answer: ErrorAnswer) {
    super(message);
    this.status = answer.status;
    this.code = answer.code;
    this.details = answer.details;
    this.body = answer.body;
  }
}

/** 400, 413, 415 or 422: the request is not valid. */
export class BadRequestError extends APIStatusError {}

/** 401: the API key is missing or not valid. */
export class AuthenticationError extends APIStatusError {}

/** 403: the API key may not make this call. */
export class PermissionDeniedError extends APIStatusError {}

/** The account has no credits left. */
export class InsufficientCreditsError extends APIStatusError {}

/** 404: the resource does not exist, or no longer exists. */
export class NotFoundError extends APIStatusError {}

/** 429: too many requests. */
export class RateLimitError extends APIStatusError {
  /** Milliseconds to wait before the next request, when the API sends it. */
  readonly retryAfter: number | undefined;

  constructor(message: string, answer: ErrorAnswer, retryAfter?: number) {
    super(message, answer);
    this.retryAfter = retryAfter;
  }
}

/** 5xx: the API could not process the request. */
export class InternalServerError extends APIStatusError {}

/**
 * The analysis failed and the API kept no answer for it. When it did, the error that matches
 * its status is thrown instead, for example `BadRequestError`.
 */
export class JobFailedError extends APIStatusError {
  declare jobId: string;

  constructor(message: string, answer: ErrorAnswer, jobId: string) {
    super(message, answer);
    this.jobId = jobId;
  }
}

/** The analysis did not finish within `timeout`. It keeps running on the server. */
export class JobTimeoutError extends APITimeoutError {
  declare jobId: string;

  constructor(jobId: string, timeout: number) {
    super(
      `Job ${jobId} did not finish within ${timeout} ms. ` +
        `It is still running: fetch it later with client.jobs.wait('${jobId}').`,
    );
    this.jobId = jobId;
  }
}

/** Text from an answer, without the control characters that a terminal or a log would act on. */
export const printable = (text: unknown): string =>
  String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

/** The `Retry-After` header in milliseconds. */
export function parseRetryAfter(headers?: Pick<Headers, 'get'>): number | undefined {
  const value = headers?.get('retry-after')?.trim() ?? '';
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : undefined;
}

function classFor(status: number, code: string | undefined): typeof APIStatusError {
  if (code?.startsWith('QUOTA_')) return InsufficientCreditsError;
  if (status === 401) return AuthenticationError;
  if (status === 403) return PermissionDeniedError;
  if (status === 404) return NotFoundError;
  if (status >= 500) return InternalServerError;
  return status >= 400 ? BadRequestError : APIStatusError;
}

/** Build the error for an answer that is not a success. */
export function statusError(
  status: number,
  body: any,
  { headers, statusText }: { headers?: Pick<Headers, 'get'>; statusText?: string } = {},
): APIStatusError {
  const error = body?.error;
  const code = typeof error?.code === 'string' ? printable(error.code) : undefined;
  const reason = printable(
    (typeof error === 'string' ? error : error?.message) ||
    body?.message ||
    statusText ||
    'Unknown error',
  );
  const message = code ? `${status} ${code}: ${reason}` : `${status}: ${reason}`;
  const answer = { status, code, details: error?.details, body };
  const Class = classFor(status, code);
  return status === 429 && Class !== InsufficientCreditsError
    ? new RateLimitError(message, answer, parseRetryAfter(headers))
    : new Class(message, answer);
}
