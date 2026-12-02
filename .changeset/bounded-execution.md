---
'@noctcore/jobs': minor
---

Bound every job attempt and every sweep tick, and report stalled jobs as final failures.

**Breaking: `timeout` is required in every queue policy.** A handler that never returns used to hold its worker slot until the process died. `defineQueue` now needs `timeout` (a duration, at most `MAX_JOB_TIMEOUT`, one day); a policy without it does not compile and throws at boot. Past the timeout the job's new `signal` aborts, the slot is freed, and the attempt fails with a `JobTimeoutError` that is retried per the policy like any other failure.

Migration: add `timeout` to every `defineQueue` policy, the longest time a healthy attempt can take with room (for example `timeout: '30s'`). Until you know, `timeout: MAX_JOB_TIMEOUT` is the closest to the old unbounded behaviour. Pass `job.signal` to the calls a handler makes (`fetch(url, { signal: job.signal })`); a handler that ignores it keeps running beside the retry, so handlers must honour the signal and be idempotent. A warning names any handler still running 5 seconds after its abort.

- `JobRun.signal` and `SweepContext.signal`: an `AbortSignal` that aborts at the timeout (reason `JobTimeoutError`) or at shutdown's drain timeout (reason `JobShutdownError`). Test code that builds a `JobOf<...>` by hand needs a `signal` too.
- Behaviour change: at the drain timeout, running jobs and sweep ticks are aborted and handed back to the queue without spending an attempt, instead of being abandoned to come back as stalled. `DrainResult.abandoned` still lists those queues.
- Sweeps: every tick has a timeout, `@Sweep(name, schedule, { timeout })` per sweep or `sweeps.timeout` for the rest (default `'15m'`, exported as `DEFAULT_SWEEP_TIMEOUT`). A timed-out tick is counted, reported and passed to `sweeps.onError`; the next tick runs as scheduled.
- Behaviour change: `sweeps.concurrency` now defaults to the number of declared sweeps instead of 1, so a slow or hung sweep no longer delays the others on a replica. A tick of a sweep whose previous tick is still running in the same process is skipped with a warning. Set `sweeps.concurrency: 1` to keep the old serial behaviour.
- Fix: a job BullMQ fails for stalling more often than `maxStalledCount` allows (its worker died or lost the lock mid-run) used to reach the failed set uncounted and unreported. It now goes through the final-failure path: `jobFailed({ final: true, reason: 'stalled' })`, the error reporter and `onFinalFailure`, exactly once. Stalls BullMQ retries are logged and counted by the new optional `JobsMetrics.jobStalled`.
- Metrics: `jobFailed` labels gain `reason` (`'error' | 'timeout' | 'stalled'`, exported as `FailureReason`; the union may grow in a minor release), and `sweepFailed(sweep, reason)` gets a second argument. `prometheusMetrics` adds a `reason` label to `job_failures_total` and `sweep_failures_total` and registers `job_stalls_total{queue,job}`. A custom `JobsMetrics` that reads these labels can now tell timeouts and stalls apart from errors.
