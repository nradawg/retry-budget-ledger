/**
 * Adapter from the shapes a real call produces onto the outcome taxonomy.
 *
 * `classifyHttpStatus` needs a bare status, which a call site rarely has in
 * hand. It has a `fetch` Response, an error thrown by a provider SDK, a
 * parsed error body, a stream error event with no status at all, or a
 * transport error. `classifyAttempt` accepts any of those and also reads the
 * server's requested wait, so the caller's backoff can honour it.
 *
 * It only reads plain properties. It never consumes a Response body.
 */

import { RetryBudgetError, describeValue } from './errors.js';
import { classifyHttpStatus, type Outcome } from './outcome.js';

export interface AttemptClassification {
  outcome: Outcome;
  /** The final HTTP status, when the input carried one. */
  status?: number;
  /** Provider error type or code that decided or accompanied the outcome. */
  errorType?: string;
  /** Wait requested by `retry-after-ms` or `retry-after`, in milliseconds. */
  retryAfterMs?: number;
}

type Bag = Record<string, unknown>;

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

const OVERLOADED_TYPES = new Set(['overloaded_error', 'rate_limit_error', 'rate_limit_exceeded']);
const FAILURE_TYPES = new Set(['api_error', 'server_error', 'timeout_error', 'internal_server_error']);
const REJECTED_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'billing_error',
]);
/** A 429 that waiting does not fix: the account is out of quota. */
const QUOTA_TYPES = new Set(['insufficient_quota', 'billing_hard_limit_reached']);
const RESPONSE_TYPES = new Set(['basic', 'cors', 'default', 'opaque', 'opaqueredirect']);
const CANCEL_NAMES = new Set(['AbortError', 'APIUserAbortError']);

function readHeader(headers: unknown, name: string): string | undefined {
  if (!isBag(headers)) return undefined;
  if (typeof headers.get === 'function') {
    const value = (headers.get as (n: string) => unknown).call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue;
    const value = headers[key];
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

/**
 * Parse `retry-after-ms` (milliseconds) or `retry-after` (delta seconds or an
 * HTTP date) into milliseconds from `nowMs`. Returns undefined when neither
 * header is present or usable. Never negative.
 */
export function parseRetryAfter(headers: unknown, nowMs: number = Date.now()): number | undefined {
  const ms = readHeader(headers, 'retry-after-ms');
  if (ms !== undefined && ms.trim() !== '') {
    const parsed = Number(ms);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const raw = readHeader(headers, 'retry-after');
  if (raw === undefined || raw.trim() === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}

function findStatus(input: Bag): number | undefined {
  const response = isBag(input.response) ? input.response : undefined;
  for (const candidate of [input.status, input.statusCode, response?.status, response?.statusCode]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 200 && candidate <= 599) {
      return candidate;
    }
  }
  return undefined;
}

function findErrorType(input: Bag): string | undefined {
  // Anthropic body and SDK error: { type: 'error', error: { type } }, possibly
  // one level deeper on the SDK's `.error`. OpenAI: { error: { type, code } }.
  let inner: unknown = input.error;
  if (isBag(inner) && isBag(inner.error)) inner = inner.error;
  const candidates: unknown[] = [];
  if (isBag(inner)) candidates.push(inner.code, inner.type);
  candidates.push(input.code, input.type);
  let fallback: string | undefined;
  for (const candidate of candidates) {
    const value = str(candidate);
    // A fetch Response has its own `type` ("basic", "cors", "default", ...),
    // which says nothing about the attempt.
    if (value === undefined || value === 'error' || RESPONSE_TYPES.has(value)) continue;
    if (QUOTA_TYPES.has(value) || OVERLOADED_TYPES.has(value) || FAILURE_TYPES.has(value) || REJECTED_TYPES.has(value)) {
      return value;
    }
    fallback ??= value;
  }
  return fallback;
}

/**
 * Classify whatever an attempt produced: a `fetch` Response, a thrown error
 * from a provider SDK or from `fetch` itself, a parsed error body, or a
 * stream error event.
 *
 * A value with no status, no known error type, and no Error identity is
 * refused rather than guessed at, for the same reason `record()` refuses an
 * unknown outcome.
 */
export function classifyAttempt(input: unknown, nowMs: number = Date.now()): AttemptClassification {
  if (typeof input === 'number') return { outcome: classifyHttpStatus(input), status: input };
  if (!isBag(input)) {
    throw new RetryBudgetError(
      'invalid-outcome',
      `classifyAttempt() received ${describeValue(input)}, which carries no HTTP status, no provider error type and is not an Error. ` +
        `Pass the Response, the thrown error, or the parsed error body. If the call returned usable data, record "success" directly.`,
    );
  }

  const result: AttemptClassification = { outcome: 'failure' };
  const status = findStatus(input);
  if (status !== undefined) result.status = status;
  const errorType = findErrorType(input);
  if (errorType !== undefined) result.errorType = errorType;
  const response = isBag(input.response) ? input.response : undefined;
  const retryAfterMs = parseRetryAfter(input.headers, nowMs) ?? parseRetryAfter(response?.headers, nowMs);
  if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;

  const name = str(input.name);
  if (name !== undefined && CANCEL_NAMES.has(name)) {
    result.outcome = 'canceled';
  } else if (errorType !== undefined && QUOTA_TYPES.has(errorType)) {
    result.outcome = 'rejected';
  } else if (status === 529 || (errorType !== undefined && OVERLOADED_TYPES.has(errorType))) {
    // 529 is the status Anthropic uses for overloaded_error. It is the
    // dependency asking for less traffic, so it must not read as `failure`.
    result.outcome = 'overloaded';
  } else if (status !== undefined && status >= 400) {
    result.outcome = classifyHttpStatus(status);
  } else if (errorType !== undefined && FAILURE_TYPES.has(errorType)) {
    result.outcome = 'failure';
  } else if (errorType !== undefined && REJECTED_TYPES.has(errorType)) {
    result.outcome = 'rejected';
  } else if (status !== undefined) {
    result.outcome = classifyHttpStatus(status);
  } else if (input instanceof Error || name !== undefined || errorType !== undefined) {
    // No status and not a cancellation: a transport error (ECONNREFUSED,
    // "fetch failed", a timeout) or an error the provider did not label.
    result.outcome = 'failure';
  } else {
    throw new RetryBudgetError(
      'invalid-outcome',
      `classifyAttempt() received ${describeValue(input)} with no HTTP status, no provider error type and no Error identity. ` +
        `The ledger will not guess whether that was work done. Pass the Response or the thrown error, or record the outcome directly.`,
    );
  }
  return result;
}
