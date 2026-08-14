/**
 * The outcome taxonomy, which is where most of this module's correctness
 * lives.
 *
 * A retry budget is only as good as its definition of "the dependency is
 * healthy". Every naive budget uses "the request completed" as that
 * definition, and that is the bug the whole library exists to avoid: a
 * dependency refusing connections in two milliseconds completes requests
 * faster than a healthy one serving them in fifty.
 *
 * So completion is not the signal. Work is. These five outcomes exist
 * because each one answers the question "did the dependency do work" with a
 * different word, and collapsing any two of them back together reintroduces
 * an amplification path.
 */

import { RetryBudgetError, describeValue } from './errors.js';

export type Outcome =
  /**
   * The dependency did the work and the client got an answer it can use.
   * This is the only outcome that credits the budget, because it is the only
   * outcome that proves the dependency has capacity to spare.
   */
  | 'success'
  /**
   * The dependency did not serve the request: connection refused, connection
   * reset, DNS failure, read timeout, 500, 502, 504. Retryable in principle.
   * Credits nothing. Under a total outage this is every outcome there is,
   * which is exactly why crediting it keeps the budget open at a dead backend.
   */
  | 'failure'
  /**
   * The dependency answered and said it is shedding load: 429, 503,
   * Retry-After, an upstream circuit breaker reporting open.
   *
   * This gets its own outcome rather than folding into `failure` because it
   * is the case operators are most tempted to treat as a success. It is a
   * real response, it arrives fast, and it proves the process is alive. It
   * also means the dependency has explicitly asked for less traffic, so
   * crediting it would rebuild the retry budget out of the dependency's own
   * pleas for mercy. That is the original bug wearing a different hat.
   */
  | 'overloaded'
  /**
   * The dependency answered and refused the request on its merits: 400, 401,
   * 403, 404, 422. The dependency is fine and the request was wrong.
   *
   * Neutral: no credit, no debit. It is tempting to credit this because it
   * proves liveness, but a client looping on malformed requests produces
   * exactly the fast-completion pattern this module refuses to trust, and a
   * validation rejection is not evidence that the dependency can carry the
   * work a retry would hand it. It does not debit either, because the client
   * will not retry it and charging for it would starve unrelated traffic.
   */
  | 'rejected'
  /**
   * The caller went away before the attempt finished: deadline expired at the
   * caller, request aborted, process shutting down. Carries no information
   * about the dependency at all, so it is neutral in both directions.
   */
  | 'canceled';

export const OUTCOMES: readonly Outcome[] = [
  'success',
  'failure',
  'overloaded',
  'rejected',
  'canceled',
];

const OUTCOME_SET = new Set<string>(OUTCOMES);

/**
 * The single place that decides what opens the budget.
 *
 * It is deliberately one line and deliberately not configurable. A knob here
 * would be a knob that lets an operator turn the library back into the naive
 * implementation without noticing, and the whole point of shipping this as a
 * separate module is that the decision is made once and audited once.
 */
export function creditsBudget(outcome: Outcome): boolean {
  return outcome === 'success';
}

export function assertOutcome(value: unknown, key: string): asserts value is Outcome {
  if (typeof value === 'string' && OUTCOME_SET.has(value)) return;
  throw new RetryBudgetError(
    'invalid-outcome',
    `RetryBudget for dependency ${JSON.stringify(key)} was given ${describeValue(value)} as an attempt outcome, ` +
      `but the only accepted values are ${OUTCOMES.map((o) => JSON.stringify(o)).join(', ')}. ` +
      `The ledger will not guess, because the difference between "success" and every other value is the difference ` +
      `between a budget that closes during an outage and one that funds retries at a dead backend. ` +
      `Classify the attempt at the call site, or pass an HTTP status through classifyHttpStatus() and forward its result.`,
    key,
  );
}

/**
 * Map a final HTTP status onto the taxonomy.
 *
 * This is a convenience, not a policy engine. It encodes the two mappings
 * that are easy to get wrong (429 and 503 are `overloaded`, not `failure`
 * and certainly not `success`) and the two that are easy to forget (408 and
 * 425 are the dependency failing to serve, not the client being wrong).
 *
 * Transport level errors never reach here because they have no status. Map
 * those to `failure` yourself.
 */
export function classifyHttpStatus(status: number): Outcome {
  if (typeof status !== 'number' || !Number.isInteger(status)) {
    throw new RetryBudgetError(
      'invalid-status',
      `classifyHttpStatus() received ${describeValue(status)}, but it requires an integer HTTP status code. ` +
        `A transport failure such as ECONNREFUSED or a read timeout has no status code at all: classify those as ` +
        `"failure" directly rather than passing 0 or NaN here, so that a missing status can never be mistaken for a served response.`,
    );
  }
  if (status < 100 || status > 599) {
    throw new RetryBudgetError(
      'invalid-status',
      `classifyHttpStatus() received the status ${status}, which is outside the 100 to 599 range that HTTP defines. ` +
        `Values such as 0 are usually a client library's placeholder for "no response arrived", and treating a placeholder ` +
        `as a served response is how a budget ends up crediting an outage. Classify no-response cases as "failure" directly.`,
    );
  }
  if (status < 200) {
    throw new RetryBudgetError(
      'invalid-status',
      `classifyHttpStatus() received the informational status ${status}, which is not a final response. ` +
        `A 1xx means the exchange is still in progress, so recording it as an outcome would credit or charge the budget ` +
        `for an attempt that has not finished. Wait for the final status and classify that instead.`,
    );
  }
  // 2xx and 3xx both mean the dependency served a response it authored. A
  // redirect is work: the dependency looked at the request and produced a
  // directive. Whether the client follows it is the client's business.
  if (status < 400) return 'success';

  if (status === 408 || status === 425) {
    // 408 Request Timeout and 425 Too Early are the dependency declining to
    // complete the exchange, not a verdict on the request's contents. They
    // belong with the failures, and they must not credit.
    return 'failure';
  }
  if (status === 429) return 'overloaded';
  if (status < 500) return 'rejected';

  if (status === 503) return 'overloaded';
  if (status === 501 || status === 505) {
    // Not Implemented and HTTP Version Not Supported are permanent verdicts on
    // the request. Retrying them is pure waste, so they are rejections even
    // though they carry a 5xx status.
    return 'rejected';
  }
  return 'failure';
}
