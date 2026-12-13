# retry-budget-ledger

A client side retry budget that does not refill itself from the failures it damps.

```ts
import { RetryBudget, classifyHttpStatus, type Outcome } from 'retry-budget-ledger';

const budget = new RetryBudget({
  key: 'payments-api',   // one ledger per dependency, always
  ratio: 0.1,            // at most ten percent extra load on top of completed work
  windowMs: 10_000,
  probeIntervalMs: 1_000,
});

async function call(request: Request): Promise<Outcome> {
  const first = await attempt(request);
  budget.record(first);
  if (first !== 'failure' && first !== 'overloaded') return first;

  const decision = budget.requestRetry();
  if (!decision.permitted) return first;   // decision.reason says which gate closed

  const permit = decision.permit;
  try {
    const retried = await attempt(request);
    permit.settle(retried);
    return retried;
  } catch (error) {
    permit.settle('failure');
    throw error;
  }
}

async function attempt(request: Request): Promise<Outcome> {
  try {
    const response = await fetch(request);
    return classifyHttpStatus(response.status);
  } catch {
    return 'failure';   // a transport error has no status, so classify it here
  }
}
```

## Feeding it real responses and errors

`classifyAttempt` accepts what a call site actually has: a `fetch` Response, an error thrown by a provider SDK, a parsed Anthropic or OpenAI error body, a stream error event with no status, or a transport error. It returns the outcome plus the wait the server asked for.

```ts
import { classifyAttempt } from 'retry-budget-ledger';

async function attempt(request: Request) {
  try {
    return classifyAttempt(await fetch(request));   // { outcome, status, retryAfterMs? }
  } catch (error) {
    return classifyAttempt(error);                  // abort is "canceled", transport errors are "failure"
  }
}
```

It differs from `classifyHttpStatus` in three ways: 529 and `overloaded_error` are `overloaded`, a 429 with `insufficient_quota` is `rejected` because waiting does not fix it, and `retry-after-ms` or `retry-after` is parsed into `retryAfterMs`. It never reads a Response body, and it throws on a value that says nothing about the attempt.

## The budget everybody writes first

A token bucket. Credit `ratio` tokens on every completed request, debit one token per retry, permit a retry while tokens remain. About thirty lines, and correct under every condition except the one it was installed for.

Healthy, the dependency answers in fifty milliseconds. A concurrency bound client with eight sockets therefore completes about a hundred and sixty requests per second, and the bucket is credited at `ratio` times a hundred and sixty per second. Then the dependency dies and starts refusing connections in two milliseconds. The same eight sockets now complete four thousand requests per second, because failing is twenty five times faster than working.

Completions are the bucket's credit source. So the credit rate goes up twenty five fold at the exact instant the dependency stopped being able to do anything at all.

Now solve for the steady state. Let `O` be original attempts and `R` be retries. Every attempt completes, so credit is `ratio * (O + R)` and debit is `R`. The bucket stops draining when

```
R = ratio * (O + R)        which is        R / attempts = ratio
```

It does not empty. It reaches equilibrium at a positive balance, permitting retries forever, and the share of traffic it permits settles at exactly the ratio the operator configured. A dashboard plotting "retry share against configured budget" reads perfectly nominal for the entire incident, because the budget is delivering its nominal amplification against a corpse.

`test/amplification.test.ts` runs that scenario against both implementations, byte for byte the same traffic through both gates:

| ten second phase | naive bucket | this ledger |
| --- | --- | --- |
| healthy, 2% failure | 32 retries | 32 retries |
| outage, sustained | 8000 retries (800/s) | 10 retries (1/s) |
| retry share of attempts at the dead backend | 20.0% (the configured ratio) | 0.025% |

The naive bucket permits **two hundred and fifty times more retries at a dead backend than it permitted at a healthy one**. This ledger permits fewer during the outage than it permitted while the dependency was healthy, which is the direction a retry budget is supposed to move.

## Only work the dependency did opens the budget

Credit is `ratio * successes-in-window`, and `success` is one of five outcomes, not a synonym for "completed":

| outcome | meaning | effect |
| --- | --- | --- |
| `success` | the dependency did the work | credits `ratio` |
| `failure` | connection refused, reset, timeout, 500, 502, 504 | nothing |
| `overloaded` | the dependency said it is shedding load: 429, 503 | nothing |
| `rejected` | the dependency refused the request on its merits: 400, 404, 422 | nothing |
| `canceled` | the caller went away | nothing |

`overloaded` gets its own outcome rather than folding into `failure` because it is the one operators are most tempted to treat as a success. It is a real response, it arrives fast, and it proves the process is alive. It also means the dependency has explicitly asked for less traffic, so crediting it would rebuild the retry budget out of the dependency's own pleas for mercy. That is the original bug wearing a different hat, and `classifyHttpStatus` refuses to make it: 429 and 503 map to `overloaded`, never to `success`.

`rejected` is neutral rather than creditable for a subtler reason. A 400 does prove liveness. It also arrives in two milliseconds, and a client looping on malformed requests produces exactly the fast completion pattern this module refuses to trust. A validation rejection is not evidence that the dependency can carry the work a retry would hand it.

The rule lives in exactly one function, `creditsBudget`, and the budget arithmetic walks the taxonomy and asks it rather than reading a `successes` field directly. Two encodings of the same rule is how the day arrives when somebody widens one of them and the ledger starts crediting 429s again.

### Retries can never be a net source of credit

A retry that succeeds is a real success and it credits normally. That is safe only because `ratio` is strictly less than one: a retry costs one token and returns at most `ratio`, so a run of successful retries always converges downward. At `ratio >= 1` a successful retry funds the next one and the budget stops bounding anything, so the constructor refuses it:

```
RetryBudget for dependency "payments-api": received a ratio of 1, but the ratio must be
strictly less than one. At one or above, a retry that succeeds credits at least the token
it cost, so a run of successful retries funds itself indefinitely and the budget stops
being a bound on anything. [...] if you need more than one retry per success then what
you need is more capacity.
```

## Closing that hole opens another

If successes are the only credit, then after a total outage there are no successes left to reopen the budget. Any fraction of zero is zero. The same arithmetic locks out a process that has merely been idle longer than its window, which has nothing wrong with it at all.

So recovery needs an allowance that does not come from the budget. Its size is a genuine design argument, not a detail, and every constraint below is load bearing:

**It must be an absolute rate, not a fraction.** A percentage floor does not exist at the moment it is needed, because the thing it is a percentage of is zero.

**It must be rate limited**, because during a total outage it is the only retry channel open. The number to size is the fleet wide total, not the per client one: two hundred clients probing once a second is two hundred requests per second arriving at something that is already down.

**It must be concurrency limited to one.** Rate limiting alone does not bound a dependency that fails slowly. Something that hangs until a thirty second read timeout would accumulate thirty in flight probes under a one second interval. One at a time bounds probe load at a dead backend to a single request no matter how slowly it dies.

**It must not debit the budget.** Probes are issued when the budget is already empty, so charging them would dig a hole that real traffic has to climb out of after the dependency recovers, which is backwards.

**It is deliberately too small to restart the budget by itself.** One probe success credits `ratio` tokens, and `ratio` is below one, so probes alone never reach the whole token a budget funded retry costs. Recovery is driven by first attempts succeeding again, which is the signal that actually means the dependency is back. The probe exists so the retry path is not dead while that happens, not so it can bootstrap itself.

The cooldown is measured from issue, not from settle, so a probe against a fast failing dependency is still spaced by the interval instead of spinning as fast as the failures come back. Abandoning a probe does not re arm it either, otherwise a request and abandon loop would be an unbounded retry channel with extra steps.

Setting `probeIntervalMs: 0` is refused rather than treated as "no limit". To turn probing off you pass `Number.POSITIVE_INFINITY`, which forces the decision to be written down.

## The debit happens when the permit is issued

Not when the attempt finishes. If the budget were charged on completion then every concurrent caller would read the same healthy balance at the same moment and every one of them would be permitted, which is the classic check then act race and it fires hardest during an outage, when hundreds of failures land at once. With six successes and `ratio: 0.5`, six simultaneous callers get exactly three permits.

The consequence is that a permit which is issued and thrown away has already cost a token. So `requestRetry()` hands back an object that must be closed exactly once, either with `settle(outcome)` or with `abandon()`. Closing it twice throws. `abandon()` returns the token and records no outcome, because no attempt was made and inventing one would teach the ledger something untrue. A spend that has already aged out of the window is not refunded, because the ledger has forgotten the debit and crediting one anyway would mint a token no success ever paid for.

## Time

Credit and debt age out of the same sliding window, and they have to age out together. If credits expired but debits did not the ledger would drift permanently negative. If debits expired but credits did not a client could spend the same success twice. The balance is allowed to go negative, which happens when retries outlive the successes that paid for them, and that is intentional: the debt clears before new credit becomes spendable.

The window is a fixed ring of buckets, so memory and per event work are constant. That matters because the hot path here is the request storm during an outage, which is the worst possible moment to be allocating a timestamp per event and scanning a list.

A clock that moves backwards is rejected, not clamped. Clamping looks harmless and quietly resurrects expired credit, during exactly the kind of incident where a clock jump is most likely. The default clock is `performance.now()` for the same reason: `Date.now()` is wall clock time and an NTP step correction can rewind it.

## Known limitations

**The banked credit is spendable in one instant.** The ledger bounds retry volume per window, not retry rate. In the simulation above, the first moments of the outage burn about 278 retries, which is `ratio` times the successes the healthy window genuinely earned. That is the allowance, correctly accounted, arriving all at once. It is not renewed, and the sustained phase drops to the probe rate. If you need a rate cap as well as a volume cap, put a limiter in front of the ledger.

**A leaked probe permit disables probing for that ledger permanently.** There is no timeout on an outstanding probe, because the correct timeout is the caller's own request deadline and the ledger does not know it. Settle or abandon in a `finally` block. `stats().probeOutstanding` and the `probe-in-flight` denial reason are there so a stuck probe is visible rather than silent.

**Nothing enforces one ledger per dependency.** Sharing a ledger across two backends means successes to the healthy one fund retries to the failing one, which is this module's own failure mode rebuilt out of correctly classified data. The required `key` makes the mistake visible at the construction site and appears in every error message, and that is all it can do.

**This is a gate, not a retry loop.** It decides whether a retry is allowed. It does not sleep, compute backoff, add jitter, hold timers, or know what a request is. Compose it with the backoff policy you already have.

**It is per process.** Fleet wide retry load is the per client allowance times the number of clients. The probe rate in particular needs to be sized against the fleet, because it is the floor that stays open when everything else has closed.

**The window has bucket granularity.** The oldest bucket retires in one step rather than sliding smoothly, so the effective window is between `windowMs * (1 - 1/bucketCount)` and `windowMs`. Raise `bucketCount` for a smoother edge.

**Credit is floating point.** `ratio * successes` is computed in binary floating point, so at an exact token boundary the comparison can differ by one token from what exact arithmetic would give. It does not accumulate, because the credit is recomputed from the window each time rather than mutated.

**Classification is the caller's job and it is the weakest link.** Every guarantee here rests on `success` meaning what it says. `classifyHttpStatus` covers the HTTP cases that are easy to get wrong, but a client that maps a cached error page or an empty 200 body to `success` has rebuilt the original bug at a layer this module cannot see.

## Test

```bash
npm install
npm test   # 91 tests: credit sources, window decay, permits, probes, and the
           # naive token bucket failing the same simulation this one passes
```

## License

MIT
