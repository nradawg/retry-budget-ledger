/**
 * The ledger itself: configuration that refuses self defeating values, the
 * budget arithmetic, and the probe allowance that makes recovery possible
 * after the budget has correctly closed to zero.
 */

import { RetryBudgetError, configError, describeValue } from './errors.js';
import { OUTCOMES, assertOutcome, creditsBudget, type Outcome } from './outcome.js';
import { SlidingTally, type SpendRef, type Tally } from './window.js';

/**
 * Counts the outcomes in the window that are allowed to fund a retry.
 *
 * This walks the taxonomy and asks `creditsBudget` rather than reading
 * `totals.success` directly. Reading the field would be one multiplication
 * faster and would put the rule "only success credits" in two places, and the
 * day somebody widened it in one place and not the other is the day the budget
 * quietly starts crediting 429s again.
 */
function creditableCount(totals: Tally): number {
  let creditable = 0;
  for (const outcome of OUTCOMES) {
    if (creditsBudget(outcome)) creditable += totals[outcome];
  }
  return creditable;
}

const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_BUCKET_COUNT = 20;
const DEFAULT_PROBE_INTERVAL_MS = 1_000;

/**
 * The default clock is performance.now() rather than Date.now().
 *
 * Date.now() is wall clock time. An NTP step correction can move it backwards
 * by seconds, and the ledger treats backwards time as a hard error precisely
 * because silently absorbing it would revive expired credit. performance.now()
 * is monotonic within a process, which is the only guarantee this module needs.
 */
const defaultNow = (): number => performance.now();

export interface RetryBudgetOptions {
  /**
   * Names the single dependency this ledger governs. Required, and it appears
   * in every error message.
   *
   * It is required because the most damaging way to misuse a retry budget is
   * to share one across dependencies: successes to a healthy service would
   * fund retries to a dead one, which is the amplification this module exists
   * to prevent, rebuilt out of correctly classified data. Nothing here can
   * enforce one ledger per dependency, but making the caller name the
   * dependency makes the mistake visible when they try.
   */
  key: string;
  /**
   * Retries permitted per success, so 0.1 means "at most ten percent extra
   * load on top of work the dependency actually completed".
   *
   * Must be greater than zero and strictly less than one. See the constructor
   * for why one is not merely a bad value but an incoherent one.
   */
  ratio: number;
  /** How long a success stays creditable. Default 10000. */
  windowMs?: number;
  /** Ring resolution. More buckets means smoother expiry. Default 20. */
  bucketCount?: number;
  /**
   * Minimum spacing between probe retries once the budget is exhausted.
   * Default 1000. Pass Number.POSITIVE_INFINITY to disable probing entirely.
   */
  probeIntervalMs?: number;
  /** Monotonic clock in milliseconds. Default performance.now(). */
  now?: () => number;
}

export type PermitKind = 'budget' | 'probe';

export type DenialReason =
  /** No credit left and probing is switched off. */
  | 'budget-exhausted'
  /** No credit left, and the one permitted probe has not reported back yet. */
  | 'probe-in-flight'
  /** No credit left, and the next probe is not due yet. */
  | 'probe-cooldown';

/**
 * Permission to make exactly one retry attempt.
 *
 * The debit happens when the permit is issued, not when the attempt finishes.
 * That ordering is load bearing: if the budget were charged on completion then
 * every concurrent caller would read the same healthy balance at the same
 * moment and every one of them would be permitted, which is the classic check
 * then act race and it fires hardest during an outage when hundreds of
 * failures land at once.
 *
 * The consequence is that a permit which is issued and then thrown away has
 * already cost a token, so a permit must always be closed. Close it in a
 * finally block.
 */
export interface RetryPermit {
  /** Whether the token came from the budget proper or from the probe allowance. */
  readonly kind: PermitKind;
  /** Record how the retry turned out. Credits the budget only on success. */
  settle(outcome: Outcome): void;
  /**
   * Close a permit whose retry was never sent. Returns the budget token if it
   * has not yet aged out, and records no outcome, because no attempt was made
   * and inventing one would teach the ledger something untrue.
   */
  abandon(): void;
}

export type RetryDecision =
  | { readonly permitted: true; readonly kind: PermitKind; readonly permit: RetryPermit }
  | {
      readonly permitted: false;
      readonly reason: DenialReason;
      /** Budget tokens available at the moment of the decision. Can be negative. */
      readonly available: number;
      /** Milliseconds until a probe could be issued, when that is knowable. */
      readonly retryAfterMs: number | null;
    };

export interface BudgetStats {
  readonly key: string;
  readonly ratio: number;
  readonly windowMs: number;
  /**
   * Every completed attempt in the window, whatever its outcome.
   *
   * This is the number a naive budget credits, and it is exported next to
   * `successes` on purpose: during a fast failing outage `completions` climbs
   * far above its healthy value while `successes` goes to zero, and seeing the
   * two side by side is how an operator recognises the failure mode this
   * module was written to avoid.
   */
  readonly completions: number;
  readonly successes: number;
  readonly failures: number;
  readonly overloads: number;
  readonly rejections: number;
  readonly cancellations: number;
  /** ratio multiplied by successes in the window. */
  readonly credit: number;
  /** Budget funded retries in the window. */
  readonly spent: number;
  /**
   * credit minus spent. Negative means retries in this window outlived the
   * successes that paid for them, which is intentional: the debt has to clear
   * before new credit becomes spendable.
   */
  readonly available: number;
  /** Probe retries issued in the window. These are not funded by the budget. */
  readonly probesIssued: number;
  readonly probeOutstanding: boolean;
  /** When the next probe becomes available, or null when probing is disabled. */
  readonly probeReadyAt: number | null;
  /** Permits handed out and not yet settled or abandoned. */
  readonly openPermits: number;
}

class Permit implements RetryPermit {
  readonly kind: PermitKind;
  private readonly budget: RetryBudget;
  private readonly spend: SpendRef | null;
  private closed = false;

  constructor(budget: RetryBudget, kind: PermitKind, spend: SpendRef | null) {
    this.budget = budget;
    this.kind = kind;
    this.spend = spend;
  }

  settle(outcome: Outcome): void {
    // Validated before the permit is marked closed, so that a caller who
    // passes a bad outcome can correct it and settle again. Burning the permit
    // on a rejected argument would leave the probe slot occupied forever.
    assertOutcome(outcome, this.budget.key);
    this.close('settle');
    this.budget.closePermit(this.kind, null);
    this.budget.record(outcome);
  }

  abandon(): void {
    this.close('abandon');
    this.budget.closePermit(this.kind, this.spend);
  }

  private close(action: string): void {
    if (this.closed) {
      throw new RetryBudgetError(
        'permit-already-closed',
        `A retry permit for dependency ${JSON.stringify(this.budget.key)} was already settled or abandoned, and ` +
          `${action}() was called on it a second time. One permit accounts for exactly one attempt, so closing it twice ` +
          `would credit or release the budget for an attempt that never happened. Hold the permit in a local variable and ` +
          `close it once, in a finally block.`,
        this.budget.key,
      );
    }
    this.closed = true;
  }
}

export class RetryBudget {
  readonly key: string;
  readonly ratio: number;
  readonly windowMs: number;
  readonly probeIntervalMs: number;

  private readonly tally: SlidingTally;
  private readonly now: () => number;
  private probeOutstanding = false;
  private nextProbeAt: number;
  private openPermits = 0;

  constructor(options: RetryBudgetOptions) {
    if (options === null || typeof options !== 'object') {
      throw configError(
        undefined,
        `expects an options object with at least { key, ratio }, but received ${describeValue(options)}. ` +
          `There is no usable default for either value: the key names the dependency this ledger governs and the ratio ` +
          `decides how much extra load the client may add, and guessing at both would produce a budget nobody chose.`,
      );
    }

    const key = options.key;
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw configError(
        undefined,
        `requires a non empty "key" naming the dependency it governs, but received ${describeValue(key)}. ` +
          `The key is required because one ledger must govern exactly one dependency: if a single ledger is shared across ` +
          `two backends then successes to the healthy one fund retries to the failing one, which is the amplification this ` +
          `module exists to prevent. Naming the dependency makes that mistake visible at the construction site.`,
      );
    }
    this.key = key;

    const ratio = options.ratio;
    if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
      throw configError(
        key,
        `requires a finite "ratio", but received ${describeValue(ratio)}. The ratio is retries permitted per success, ` +
          `so a non finite value has no meaning as an allowance and every comparison against it would be false or infinite.`,
      );
    }
    if (ratio <= 0) {
      throw configError(
        key,
        `received a ratio of ${ratio}, but the ratio must be greater than zero. A ratio of zero or less permits no retry ` +
          `ever, which is a decision better expressed by not consulting a budget at all. If you want retries switched off, ` +
          `remove the retry, so that the absence is visible in the code rather than hidden in a configuration value.`,
      );
    }
    if (ratio >= 1) {
      throw configError(
        key,
        `received a ratio of ${ratio}, but the ratio must be strictly less than one. At one or above, a retry that ` +
          `succeeds credits at least the token it cost, so a run of successful retries funds itself indefinitely and the ` +
          `budget stops being a bound on anything. Below one the arithmetic guarantees that retries can never be a net ` +
          `source of credit, which is the property that makes this a budget. Pick a value such as 0.1 for ten percent ` +
          `extra load, and if you need more than one retry per success then what you need is more capacity.`,
      );
    }
    this.ratio = ratio;

    // Only `undefined` counts as "not supplied". An explicit null falls through
    // to validation and is rejected, because null is what a caller writes when
    // they mean "no limit" or "off", and quietly substituting the default would
    // hand them the opposite of what they asked for.
    const windowMs = options.windowMs === undefined ? DEFAULT_WINDOW_MS : options.windowMs;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw configError(
        key,
        `received a windowMs of ${describeValue(windowMs)}, but it must be a finite number of milliseconds greater than ` +
          `zero. The window is how long a success stays creditable: too short and a brief lull starves the budget, too long ` +
          `and a week of healthy traffic gets spent in the first second of an outage. Ten seconds is a reasonable default.`,
      );
    }
    this.windowMs = windowMs;

    const bucketCount = options.bucketCount === undefined ? DEFAULT_BUCKET_COUNT : options.bucketCount;
    if (typeof bucketCount !== 'number' || !Number.isInteger(bucketCount) || bucketCount < 1) {
      throw configError(
        key,
        `received a bucketCount of ${describeValue(bucketCount)}, but it must be an integer of at least one. ` +
          `The bucket count is the resolution at which the window expires: with one bucket the entire window of credit ` +
          `vanishes at once, and with twenty it retires in twentieth slices. Twenty is a reasonable default.`,
      );
    }
    if (windowMs / bucketCount < 1) {
      throw configError(
        key,
        `received windowMs ${windowMs} with bucketCount ${bucketCount}, which makes each bucket ` +
          `${windowMs / bucketCount} milliseconds wide. Buckets narrower than a millisecond cannot be resolved by a clock ` +
          `that reports whole milliseconds, so most of the ring would sit permanently empty while the real window shrank ` +
          `to something you did not choose. Lower bucketCount or raise windowMs so that each bucket is at least one millisecond.`,
      );
    }

    const probeIntervalMs =
      options.probeIntervalMs === undefined ? DEFAULT_PROBE_INTERVAL_MS : options.probeIntervalMs;
    if (typeof probeIntervalMs !== 'number' || Number.isNaN(probeIntervalMs)) {
      throw configError(
        key,
        `received a probeIntervalMs of ${describeValue(probeIntervalMs)}, but it must be a number of milliseconds ` +
          `greater than zero, or Number.POSITIVE_INFINITY to disable probing entirely.`,
      );
    }
    if (probeIntervalMs <= 0) {
      throw configError(
        key,
        `received a probeIntervalMs of ${probeIntervalMs}. Zero or a negative interval would mean an unlimited rate of ` +
          `probe retries whenever the budget is empty, which is exactly the unbounded amplification at a dead backend that ` +
          `this ledger exists to prevent, delivered through the recovery path instead of the budget. Pass a positive ` +
          `interval such as 1000, or pass Number.POSITIVE_INFINITY if you genuinely want no probing and accept that the ` +
          `budget will not reopen until unretried first attempts start succeeding again.`,
      );
    }
    this.probeIntervalMs = probeIntervalMs;

    const clock = options.now === undefined ? defaultNow : options.now;
    if (typeof clock !== 'function') {
      throw configError(
        key,
        `received ${describeValue(clock)} as "now", but it must be a function returning monotonic milliseconds. ` +
          `Pass performance.now, or a virtual clock in tests. Do not pass Date.now: an NTP correction can move it ` +
          `backwards, and this ledger rejects backwards time rather than quietly reviving expired credit.`,
      );
    }
    this.now = clock;

    const startAt = this.readClock();
    this.tally = new SlidingTally(key, windowMs, bucketCount, startAt);
    // Negative infinity rather than startAt, so that the very first probe is
    // available immediately. A process that has just started has an empty
    // window for the same reason a process in an outage does, and refusing it
    // a probe would make a cold start behave like a dead dependency.
    this.nextProbeAt = Number.NEGATIVE_INFINITY;
  }

  /**
   * Record the outcome of an attempt that did not need a permit, which means
   * every first attempt.
   *
   * Every first attempt has to come through here, not only the ones that go on
   * to fail. Successes are the sole source of credit, so a caller that reports
   * only its failures builds a ledger that is permanently empty and a client
   * that can never retry anything.
   */
  record(outcome: Outcome): void {
    assertOutcome(outcome, this.key);
    const now = this.readClock();
    this.tally.advanceTo(now);
    this.tally.addOutcome(outcome);
  }

  /**
   * Ask permission for one retry.
   *
   * The order of the checks is the design. Budget first, because a client with
   * genuine credit should spend it. Probes only once the budget is exhausted,
   * because a probe granted on top of a healthy budget is not a probe, it is a
   * second budget nobody sized.
   */
  requestRetry(): RetryDecision {
    const now = this.readClock();
    this.tally.advanceTo(now);
    const totals = this.tally.totals();
    const available = this.availableFrom(totals);

    if (available >= 1) {
      const spend = this.tally.addSpend();
      this.openPermits += 1;
      return { permitted: true, kind: 'budget', permit: new Permit(this, 'budget', spend) };
    }

    if (this.probeIntervalMs === Number.POSITIVE_INFINITY) {
      return { permitted: false, reason: 'budget-exhausted', available, retryAfterMs: null };
    }
    if (this.probeOutstanding) {
      // One probe at a time, deliberately. Rate limiting alone is not enough:
      // a dependency that fails slowly, by hanging until a thirty second read
      // timeout, would accumulate one probe per interval for the whole thirty
      // seconds. Concurrency of one bounds the in flight probe load at a dead
      // backend to a single request no matter how slowly it dies.
      return { permitted: false, reason: 'probe-in-flight', available, retryAfterMs: null };
    }
    if (now < this.nextProbeAt) {
      return { permitted: false, reason: 'probe-cooldown', available, retryAfterMs: this.nextProbeAt - now };
    }

    this.probeOutstanding = true;
    // Measured from issue rather than from settle, so that a probe against a
    // fast failing dependency is still spaced by the interval instead of
    // spinning as fast as the failures come back.
    this.nextProbeAt = now + this.probeIntervalMs;
    this.tally.addProbe();
    this.openPermits += 1;
    // A probe carries no SpendRef because it is not funded by the budget.
    // Charging probes against the budget would dig the ledger into a hole that
    // real retries have to climb out of once the dependency recovers, which is
    // the opposite of what the probe allowance is for.
    return { permitted: true, kind: 'probe', permit: new Permit(this, 'probe', null) };
  }

  /** A snapshot of the window. Advances the clock, so the numbers are current. */
  stats(): BudgetStats {
    const now = this.readClock();
    this.tally.advanceTo(now);
    const totals = this.tally.totals();
    const completions =
      totals.success + totals.failure + totals.overloaded + totals.rejected + totals.canceled;
    const probeReadyAt =
      this.probeIntervalMs === Number.POSITIVE_INFINITY
        ? null
        : this.nextProbeAt === Number.NEGATIVE_INFINITY
          ? now
          : this.nextProbeAt;
    return {
      key: this.key,
      ratio: this.ratio,
      windowMs: this.windowMs,
      completions,
      successes: totals.success,
      failures: totals.failure,
      overloads: totals.overloaded,
      rejections: totals.rejected,
      cancellations: totals.canceled,
      credit: this.ratio * creditableCount(totals),
      spent: totals.spends,
      available: this.availableFrom(totals),
      probesIssued: totals.probes,
      probeOutstanding: this.probeOutstanding,
      probeReadyAt,
      openPermits: this.openPermits,
    };
  }

  /** @internal Closes the bookkeeping a permit owns. Called only by Permit. */
  closePermit(kind: PermitKind, refund: SpendRef | null): void {
    this.openPermits -= 1;
    if (kind === 'probe') {
      // The cooldown is not reset here. If closing a probe re armed it
      // immediately, a caller that requested and abandoned in a loop could
      // issue probes as fast as it could call, which turns the probe allowance
      // back into an unbounded retry channel.
      this.probeOutstanding = false;
      return;
    }
    if (refund !== null) this.tally.refundSpend(refund);
  }

  /**
   * The whole argument, in one line of arithmetic.
   *
   * Credit comes from creditable outcomes alone, which is `success` and
   * nothing else. Not completions, not failures, and not a 429 that arrived in
   * a millisecond. During an outage this term goes to zero on the schedule of
   * the window and the budget closes, which is the entire point.
   */
  private availableFrom(totals: Tally): number {
    return this.ratio * creditableCount(totals) - totals.spends;
  }

  private readClock(): number {
    const now = this.now();
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new RetryBudgetError(
        'invalid-clock',
        `The clock supplied to the retry budget for dependency ${JSON.stringify(this.key)} returned ` +
          `${describeValue(now)} instead of a finite number of milliseconds. Comparisons against a non number are ` +
          `unpredictable and comparisons against NaN are all false, so the ledger would either permit everything or ` +
          `nothing with no way to tell which. Supply a monotonic clock such as performance.now().`,
        this.key,
      );
    }
    return now;
  }
}
