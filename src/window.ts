/**
 * The sliding tally the ledger is built on.
 *
 * Two properties matter here and neither is negotiable.
 *
 * FIRST, EVERYTHING DECAYS. A budget that banks credit forever is a budget
 * that spends a week of healthy traffic in the first second of an outage.
 * Successes age out, and so do the retries they paid for. The pair has to
 * age out together: if credits expired but debits did not the ledger would
 * drift permanently negative, and if debits expired but credits did not a
 * client could spend the same success twice.
 *
 * SECOND, MEMORY IS BOUNDED. This runs in the hot path of every failed
 * request, including the request storm during an outage, which is the worst
 * possible moment to be allocating one timestamp per event and scanning a
 * list. So the tally is a fixed ring of buckets: constant memory, constant
 * work per event, and the only cost is that the oldest bucket expires in one
 * step rather than sliding smoothly.
 */

import { RetryBudgetError } from './errors.js';
import type { Outcome } from './outcome.js';

export interface Tally {
  readonly success: number;
  readonly failure: number;
  readonly overloaded: number;
  readonly rejected: number;
  readonly canceled: number;
  /** Retries funded by the budget proper. Probes are counted separately. */
  readonly spends: number;
  /** Retries issued on the probe allowance, which the budget does not fund. */
  readonly probes: number;
}

interface Bucket {
  /** Which slice of time this bucket holds, as a bucket index since the epoch. */
  seq: number;
  success: number;
  failure: number;
  overloaded: number;
  rejected: number;
  canceled: number;
  spends: number;
  probes: number;
}

/**
 * A handle to one recorded spend, so an unused permit can give it back.
 *
 * It carries the bucket sequence rather than an array index because the ring
 * reuses indexes. Refunding by index would let a permit that was issued a
 * full window ago decrement a bucket belonging to the present, which would
 * hand the caller free budget for a retry that expired long before.
 */
export interface SpendRef {
  readonly seq: number;
}

function blankBucket(seq: number): Bucket {
  return { seq, success: 0, failure: 0, overloaded: 0, rejected: 0, canceled: 0, spends: 0, probes: 0 };
}

function resetBucket(bucket: Bucket, seq: number): void {
  bucket.seq = seq;
  bucket.success = 0;
  bucket.failure = 0;
  bucket.overloaded = 0;
  bucket.rejected = 0;
  bucket.canceled = 0;
  bucket.spends = 0;
  bucket.probes = 0;
}

export class SlidingTally {
  private readonly key: string;
  private readonly ring: Bucket[];
  private readonly bucketCount: number;
  private readonly bucketMs: number;
  private seq: number;
  private lastNow: number;

  constructor(key: string, windowMs: number, bucketCount: number, startAt: number) {
    this.key = key;
    this.bucketCount = bucketCount;
    this.bucketMs = windowMs / bucketCount;
    this.ring = [];
    for (let i = 0; i < bucketCount; i += 1) this.ring.push(blankBucket(Number.NEGATIVE_INFINITY));
    this.lastNow = startAt;
    this.seq = Math.floor(startAt / this.bucketMs);
    resetBucket(this.slot(this.seq), this.seq);
  }

  /**
   * Advance the window to `now`, retiring whatever fell off the back.
   *
   * A clock that moves backwards is rejected rather than clamped. Clamping
   * would look harmless and would quietly resurrect expired credit: the ledger
   * would keep counting successes that are older than the window against a
   * present that has not caught up to them, and it would do it during exactly
   * the kind of incident where a clock jump is most likely.
   */
  advanceTo(now: number): void {
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new RetryBudgetError(
        'invalid-clock',
        `The clock supplied to the retry budget for dependency ${JSON.stringify(this.key)} returned ${String(now)}, ` +
          `which is not a finite number of milliseconds. Every budget comparison against a NaN is false, so a broken ` +
          `clock would silently permit nothing and report an empty window forever. Supply a monotonic clock that returns ` +
          `finite milliseconds, such as performance.now().`,
        this.key,
      );
    }
    if (now < this.lastNow) {
      throw new RetryBudgetError(
        'invalid-clock',
        `The clock supplied to the retry budget for dependency ${JSON.stringify(this.key)} moved backwards from ` +
          `${this.lastNow} to ${now}. This ledger ages successes and retries out of a sliding window, so time running ` +
          `backwards would revive credit that has already expired and reopen the budget in the middle of an outage. ` +
          `Use a monotonic source such as performance.now() rather than Date.now(), which an NTP correction can rewind.`,
        this.key,
      );
    }
    this.lastNow = now;

    const seq = Math.floor(now / this.bucketMs);
    if (seq === this.seq) return;

    // Reset exactly the slots that time has just walked onto, which are the
    // ones holding sequence numbers a full ring older. Resetting a fixed count
    // backwards from the new position instead would clear buckets that are
    // still inside the window, erasing live retries and handing back budget
    // that was already spent.
    //
    // The lower bound clamps a jump of more than one whole window to the ring
    // size. Without it a process that was suspended for an hour would spin
    // through millions of iterations at the moment it resumed, on the request
    // path, during whatever incident suspended it.
    const from = Math.max(this.seq + 1, seq - this.bucketCount + 1);
    for (let s = from; s <= seq; s += 1) resetBucket(this.slot(s), s);
    this.seq = seq;
  }

  addOutcome(outcome: Outcome): void {
    const bucket = this.current();
    bucket[outcome] += 1;
  }

  addSpend(): SpendRef {
    this.current().spends += 1;
    return { seq: this.seq };
  }

  /**
   * Give back a spend that never turned into a request.
   *
   * Returns false when the spend has already aged out of the window, which is
   * the correct outcome rather than an error: the budget has already forgotten
   * the debit, so there is nothing left to refund and crediting one anyway
   * would mint a token out of nothing.
   */
  refundSpend(ref: SpendRef): boolean {
    const bucket = this.slot(ref.seq);
    if (bucket.seq !== ref.seq || bucket.spends <= 0) return false;
    bucket.spends -= 1;
    return true;
  }

  addProbe(): void {
    this.current().probes += 1;
  }

  totals(): Tally {
    let success = 0;
    let failure = 0;
    let overloaded = 0;
    let rejected = 0;
    let canceled = 0;
    let spends = 0;
    let probes = 0;
    for (const bucket of this.ring) {
      success += bucket.success;
      failure += bucket.failure;
      overloaded += bucket.overloaded;
      rejected += bucket.rejected;
      canceled += bucket.canceled;
      spends += bucket.spends;
      probes += bucket.probes;
    }
    return { success, failure, overloaded, rejected, canceled, spends, probes };
  }

  private current(): Bucket {
    return this.slot(this.seq);
  }

  private slot(seq: number): Bucket {
    // The double modulo keeps the index non negative for callers whose clock
    // starts below zero, which a custom monotonic source is free to do.
    const index = ((seq % this.bucketCount) + this.bucketCount) % this.bucketCount;
    const bucket = this.ring[index];
    // The ring is allocated to full length in the constructor and never
    // resized, so this branch is unreachable. It exists because
    // noUncheckedIndexedAccess is on and silently substituting a fresh bucket
    // would turn an impossible bug into lost accounting.
    if (bucket === undefined) {
      throw new RetryBudgetError(
        'invalid-config',
        `The retry budget for dependency ${JSON.stringify(this.key)} computed the out of range bucket index ${index} ` +
          `for a ring of ${this.bucketCount} buckets. This is a bug in retry-budget-ledger, not in your configuration. ` +
          `Please report it with the windowMs and bucketCount you constructed the ledger with.`,
        this.key,
      );
    }
    return bucket;
  }
}
