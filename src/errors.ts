/**
 * Every refusal in this module throws the same error type with a machine
 * readable code and a message that says what happened, why it matters, and
 * what to do about it.
 *
 * A retry budget is a safety device. When it is misconfigured or fed
 * ambiguous input the failure mode is not a wrong number on a dashboard, it
 * is a client that amplifies load into a dependency that is already down.
 * So this module refuses rather than guesses, and the refusal has to be
 * legible at three in the morning to somebody who did not write it.
 */

export type RetryBudgetErrorCode =
  /** A constructor option was missing, out of range, or self defeating. */
  | 'invalid-config'
  /** A value was passed where an `Outcome` was required. */
  | 'invalid-outcome'
  /** `classifyHttpStatus` was handed something that is not a final HTTP status. */
  | 'invalid-status'
  /** The injected clock returned a non finite value or moved backwards. */
  | 'invalid-clock'
  /** A permit was settled or abandoned more than once. */
  | 'permit-already-closed';

export class RetryBudgetError extends Error {
  readonly code: RetryBudgetErrorCode;
  /** The dependency key of the ledger that raised this, when one exists yet. */
  readonly key: string | undefined;

  constructor(code: RetryBudgetErrorCode, message: string, key?: string) {
    super(message);
    this.name = 'RetryBudgetError';
    this.code = code;
    this.key = key;
    // Restores the prototype chain when this module is compiled down to ES5 by
    // a consumer's bundler, so `instanceof RetryBudgetError` keeps working.
    Object.setPrototypeOf(this, RetryBudgetError.prototype);
  }
}

/**
 * Renders a value for inclusion in an error message without ever throwing.
 *
 * Error construction runs on the path where something is already wrong, so a
 * formatter that can itself throw (JSON.stringify on a cycle, a getter that
 * blows up) would replace a good diagnostic with a confusing one.
 */
export function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return 'a function';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  return 'an object';
}

export function configError(key: string | undefined, message: string): RetryBudgetError {
  const prefix = key === undefined ? 'RetryBudget' : `RetryBudget for dependency ${JSON.stringify(key)}`;
  return new RetryBudgetError('invalid-config', `${prefix}: ${message}`, key);
}
