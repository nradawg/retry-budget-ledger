/**
 * retry-budget-ledger: a client side retry budget that does not refill itself
 * from the failures it damps.
 *
 * THE BUDGET EVERYBODY WRITES FIRST
 *
 * A token bucket. Credit `ratio` tokens on every completed request, debit one
 * token per retry, permit a retry while tokens remain. It is about thirty
 * lines and it is correct under every condition except the one it was
 * installed for.
 *
 * The failure runs like this. Healthy, the dependency answers in fifty
 * milliseconds. A concurrency bound client with eight sockets therefore
 * completes about a hundred and sixty requests per second, and the budget
 * credits `ratio` times a hundred and sixty per second. Then the dependency
 * dies and starts refusing connections in two milliseconds. The same eight
 * sockets now complete four thousand requests per second, because failing is
 * twenty five times faster than working. Completions are the budget's credit
 * source, so the credit rate goes up twenty five fold at the exact instant
 * the dependency stopped being able to do anything at all.
 *
 * Now solve for the steady state. Let O be original attempts and R be retries.
 * Every attempt completes, so credit is `ratio * (O + R)` and debit is `R`.
 * The budget stops draining when `R = ratio * (O + R)`, which is
 * `R = O * ratio / (1 - ratio)`. At `ratio = 0.2` that settles at twenty five
 * percent retry amplification, forever, against a backend that is serving
 * nothing. The bucket never empties. It reaches equilibrium at a positive
 * balance, so the gauge an operator is watching reads healthy for the entire
 * outage, and it reads healthy because it is measuring the outage.
 *
 * WHAT THIS DOES INSTEAD
 *
 * Only `success` credits the ledger. Not completions, not failures, and in
 * particular not a 429 or a 503, which are the fastest and most tempting
 * responses an overloaded dependency produces. Credit is
 * `ratio * successes-in-window` and debit is retries-in-window, both aging out
 * of the same sliding window so that neither outlives the other.
 *
 * Under a total outage successes go to zero on the schedule of the window and
 * the budget closes. That is the correct behaviour and it creates the obvious
 * next problem.
 *
 * THE HOLE THAT CLOSING THE FIRST ONE OPENS
 *
 * If successes are the only credit, then after a total outage there are no
 * successes left to reopen the budget. A ratio of zero successes is zero, and
 * scaling nothing produces nothing. The same arithmetic locks out a process
 * that has merely been idle longer than its window, which has nothing wrong
 * with it at all.
 *
 * So recovery needs an allowance that does not come from the budget, and its
 * size is a genuine design argument rather than a detail:
 *
 *   IT MUST BE AN ABSOLUTE RATE, NOT A FRACTION. Any fraction of zero is zero,
 *   so a percentage based floor does not exist at the moment it is needed.
 *
 *   IT MUST BE RATE LIMITED, because it is the only retry channel open during
 *   a total outage, and N clients probing at one per second is N requests per
 *   second arriving at something that is already down. The number to size is
 *   the fleet wide total, not the per client one.
 *
 *   IT MUST BE CONCURRENCY LIMITED TO ONE, because rate limiting alone does
 *   not bound a dependency that fails slowly. Something that hangs until a
 *   thirty second read timeout would accumulate thirty in flight probes under
 *   a one second interval.
 *
 *   IT MUST NOT DEBIT THE BUDGET. Probes are issued when the budget is already
 *   empty, so charging them would dig a hole that real traffic has to climb
 *   out of after the dependency recovers.
 *
 *   IT IS DELIBERATELY TOO SMALL TO RESTART THE BUDGET BY ITSELF. One probe
 *   success credits `ratio` tokens, and `ratio` is below one, so probes alone
 *   never reach the one token a budget funded retry costs. Recovery is driven
 *   by first attempts succeeding again, which is the signal that actually
 *   means the dependency is back. The probe exists so the retry path is not
 *   dead while that happens, not so it can bootstrap itself.
 *
 * WHAT THIS IS NOT
 *
 * It is a gate, not a retry loop. It decides whether a retry is allowed. It
 * does not sleep, does not compute backoff, does not know what a request is,
 * and holds no timers. Compose it with whatever backoff and jitter policy you
 * already have, and keep one ledger per dependency.
 */

export { RetryBudget } from './budget.js';
export type {
  RetryBudgetOptions,
  RetryDecision,
  RetryPermit,
  PermitKind,
  DenialReason,
  BudgetStats,
} from './budget.js';

export { OUTCOMES, assertOutcome, classifyHttpStatus, creditsBudget } from './outcome.js';
export type { Outcome } from './outcome.js';

export { RetryBudgetError } from './errors.js';
export type { RetryBudgetErrorCode } from './errors.js';

export type { Tally } from './window.js';

export { classifyAttempt, parseRetryAfter } from './classify.js';
export type { AttemptClassification } from './classify.js';
