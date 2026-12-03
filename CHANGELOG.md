# Changelog

<!-- Generated from changelog/releases.json by harness release-notes. Edit the changesets, not this file. -->

Each package has its own version. Each section is one publish run, named by its date, with every package and version it published. The same notes are on the [docs site](https://noctcore.github.io/jobs/changelog/) and in the GitHub release of each run.

## 2026-12-03.3

Published `@noctcore/jobs` 0.4.0.

### Behaviour changes and actions needed

- `@noctcore/jobs`: Bound the shutdown helper's flush and the queue close, and lower the default drain timeout to 15 s so a shutdown with Redis gone keeps a margin under the deadline. ([#31](https://github.com/noctcore/jobs/pull/31), [docs](https://noctcore.github.io/jobs/guides/shutdown/))

  **Behaviour change:** the default `shutdown.drainTimeoutMs` is 15 s instead of 20 s, so running jobs get 5 s less to finish before they are aborted and handed back. `flush` now gets the time left before `deadlineMs`, and at least 1 s, then is abandoned with a logged error, so a hanging flush no longer keeps the process alive until SIGKILL. Closing the queues is cut off after 2 s. Exit codes and the signal re-raise are unchanged.

  **Action needed:** if jobs rely on the 20 s drain, set `shutdown.drainTimeoutMs: 20_000` and raise `deadlineMs` (and your orchestrator's grace period) by 5 s; otherwise nothing.

## 2026-12-03.2

Published `@noctcore/jobs` 0.3.0.

### Behaviour changes and actions needed

- `@noctcore/jobs`: Trim the public API to what the docs describe, and publish the stability policy: what is semver API, which stored and observable formats are promised, the support matrix and the road to 1.0. ([#28](https://github.com/noctcore/jobs/pull/28), [docs](https://noctcore.github.io/jobs/reference/stability/))

  **Behaviour change:** `JobsRuntime` is now an abstract class that carries only its four documented members (`queue`, `drain`, `whenSweepsScheduled`, `scheduledSweeps`); `producerConnection` and `close` are no longer part of the public type. `JobQueue` is now an interface, so `new JobQueue(...)` and `instanceof JobQueue` are gone; its `pause` member is gone too (use `pauseFor`). `JobHost` no longer carries the internal host binding in its type. These names are no longer exported: `JOBS_OPTIONS`, `ENVELOPE_KEY`, `QueuePause`, `producerConnectionOptions`, `workerConnectionOptions`. A throwing `close()` can no longer hide the configuration error that failed the boot.

  **Action needed:** take the shared producer client from your own ioredis client or `resolveConnection()`, not from `JobsRuntime.producerConnection`; import `JobQueue` as a type (`import { type JobQueue }`; a value import no longer compiles under `verbatimModuleSyntax`), drop any `new JobQueue(...)`, `instanceof JobQueue` and `queue.pause` use and inject the queue with `@InjectQueue` or `queueToken()`; for `_jobs` use the string, it is a documented format; build your own options with `resolveConnection()` instead of `producerConnectionOptions()` or `workerConnectionOptions()`. A type that extended `JobsRuntime` or injected `JOBS_OPTIONS` has no replacement.

  <details><summary>Details</summary>

  - New page "Stability and support": the semver statement, the persisted and observable formats that count as API (dedupe id, the `_jobs` envelope, the sweeps queue and scheduler ids, metric names and labels, span names and attributes, error reporter tags), the deprecation policy, the support matrix, the Windows shutdown limits and the 1.0 checklist.
  - `UnrecoverableError` is documented as BullMQ's own class, re-exported unchanged.
  - Docs fixes: the connections page says which log line uses `describeConnection`, the sweeps page words the 30 February case as the parser refuses it, the shutdown page gives the real worst-case drain (`drainTimeoutMs` plus 2 s hand-back plus 1 s record grace), and the timeouts page says a timeout above `MAX_JOB_TIMEOUT` throws at boot.

  </details>

## 2026-12-03

Published `@noctcore/jobs` 0.2.0.

### Behaviour changes and actions needed

- `@noctcore/jobs`: Fail fast on configuration, and accept TLS settings. ([#21](https://github.com/noctcore/jobs/pull/21), [docs](https://noctcore.github.io/jobs/guides/connections/))

  **Behaviour change:** the `ioredis` peer range is now `>=5.4.0 <6` (it was `>=5.4.0 <7`). ioredis 6 fails the typecheck of this package and was never tested.

  **Action needed:** stay on ioredis 5 until a later release supports 6.

  <details><summary>Details</summary>

  - A sweep with an invalid cron pattern or an unknown time zone now fails the boot with an error that names the sweep, the field and the value. Before, it was retried as if Redis were down, so the app booted after 5 s with a "Redis did not answer" warning and every sweep declared after the bad one was never scheduled. A pattern that can never fire is refused too.
  - `prometheusMetrics(promClient)` compiles against the real `prom-client` 15 module without a cast. The `registers` option is now typed `readonly object[]` (it was `unknown[]`).
  - New `connection` option beside `redisUrl`: `connection.tls` takes `ca`, `cert`, `key`, `passphrase`, `servername` and `rejectUnauthorized`, validated at boot and applied to the producer and every worker connection. `redisUrl` alone works as before. Sentinel and Cluster settings are refused with an error that gives the reason, and are documented non-goals. New exports: `resolveConnection`, `describeConnection` and the `RedisConnectionOptions`, `RedisTlsOptions` and `PemInput` types.

  </details>

- `@noctcore/jobs`: Bound every job attempt and sweep tick with a timeout, hand running jobs back at shutdown, and report every final failure exactly once, stalled jobs included. ([#22](https://github.com/noctcore/jobs/pull/22), [docs](https://noctcore.github.io/jobs/guides/timeouts/))

  **Behaviour change:** `timeout` is now required in every queue policy; a policy without it does not compile and throws at boot. A handler that never returns used to hold its worker slot until the process died; past the timeout the job's new `signal` aborts, the slot is freed, and the attempt fails with a `JobTimeoutError` that is retried per the policy like any other failure. At the drain timeout, running jobs and sweep ticks are aborted and handed back to the queue without spending an attempt, instead of being abandoned to come back as stalled. `sweeps.concurrency` now defaults to the number of declared sweeps instead of 1, and a tick of a sweep whose previous tick is still running in the same process is skipped with a warning. `prometheusMetrics` adds a `reason` label to `jobs_job_failures_total` and `jobs_sweep_failures_total`, so each existing series splits by reason.

  **Action needed:** add `timeout` to every `defineQueue` policy, the longest time a healthy attempt can take with room (for example `timeout: '30s'`); until you know, `timeout: MAX_JOB_TIMEOUT` (one day) is the closest to the old unbounded behaviour. Pass `job.signal` to the calls a handler makes (`fetch(url, { signal: job.signal })`) and keep handlers idempotent: a handler that ignores the signal keeps running beside the retry, and a warning names any handler still running 5 seconds after its abort. Test code that builds a `JobOf<...>` by hand needs a `signal` too. Set `sweeps.concurrency: 1` to keep the old serial sweeps. In alerts and dashboards that match the failure series exactly, aggregate the reason away (`sum without (reason) (...)` or `sum by (queue, job, final) (...)`) or use the new label.

  <details><summary>Details</summary>

  - `JobRun.signal` and `SweepContext.signal`: an `AbortSignal` that aborts at the timeout (reason `JobTimeoutError`) or at shutdown's drain timeout (reason `JobShutdownError`). `DrainResult.abandoned` still lists the queues whose jobs were handed back.
  - Sweeps: every tick has a timeout, `@Sweep(name, schedule, { timeout })` per sweep or `sweeps.timeout` for the rest (default `'15m'`, exported as `DEFAULT_SWEEP_TIMEOUT`). A timed-out tick is counted, reported and passed to `sweeps.onError`; the next tick runs as scheduled.
  - Fix: a job BullMQ fails for stalling more often than `maxStalledCount` allows (its worker died or lost the lock mid-run) used to reach the failed set uncounted and unreported. It now goes through the final-failure path: `jobFailed({ final: true, reason: 'stalled' })`, the error reporter and `onFinalFailure`, exactly once. Stalls BullMQ retries are logged and counted by the new optional `JobsMetrics.jobStalled`.
  - Fix: failures are now counted and reported from the worker's `failed` event, after BullMQ stored them, instead of when `handle()` threw. A worker that lost the job's lock used to report a final failure BullMQ then refused to store; the job ran again and could be reported a second time, or succeed after `onFinalFailure` had run. Now each final failure is reported exactly once, and a failure followed by a successful rerun reports nothing. `onFinalFailure` and the error reporter run after the attempt's span has ended. Failed sweep ticks follow the same rule: `sweepFailed`, the error reporter and `sweeps.onError` run once per failure BullMQ stored. `drain()` waits (within the drain timeout, and at least 1 s) for the report and `onFinalFailure` of a job that failed in the drain window, and logs those that did not finish. A throwing `jobFailed` metric no longer skips the report and the hook. Reporting is at most once: a failure whose stored reply BullMQ never received is not reported.
  - Metrics: `jobFailed` labels gain `reason` (`'error' | 'timeout' | 'stalled'`, exported as `FailureReason`; the union may grow in a minor release), and `sweepFailed(sweep, reason)` gets a second argument. `prometheusMetrics` registers `job_stalls_total{queue,job}`. A custom `JobsMetrics` that reads these labels can now tell timeouts and stalls apart from errors.

  </details>

### Fixes

- `@noctcore/jobs`: Point the package homepage and README at the new [docs site](https://noctcore.github.io/jobs/). ([#5](https://github.com/noctcore/jobs/pull/5))

## 2026-11-21

Published `@noctcore/jobs` 0.1.0.

### New

- `@noctcore/jobs`: First release: BullMQ 6 for NestJS with the safe choice made the default.

  <details><summary>Details</summary>

  > **Pre-1.0.** The API may change between minor versions. Pin an exact version.

  ### Highlights

  - **Policies that refuse unsafe options at compile time.** `defineQueue(name, policy)` requires attempts, a jittered backoff (`expo()` or `fixed()`), bounded retention for completed and failed jobs, and a concurrency. One attempt has to be spelled `'once'`; unbounded retention, retries without a backoff and a backoff without jitter do not type-check.
  - **Dedupe is a required choice on every enqueue.** `queue.add(name, data, { dedupe })` takes `dedupe.window(key, ttl)`, `dedupe.until(key)`, `dedupe.debounce(key, wait)` or `dedupe.none()`. Keys are hashed with SHA-256, a colon is refused, and there is no caller-built `jobId`, so a dedupe never depends on how long a job is retained.
  - **Two Redis connection policies.** Producers fail fast (no offline queue, one retry, a command timeout, and an immediate refusal while an outage is known), so a request never hangs on an enqueue. Workers keep BullMQ's never-give-up policy. Every connection is built from the whole `redisUrl`: password, username, db and TLS included.
  - **`@Worker(queue)` with a `JobHost` base.** Typed jobs, the producer's context and trace carried into the worker, a span per attempt, duration and failure metrics, `onFinalFailure` called once when a job fails for good, and errors classified as retryable or fatal.
  - **`@Sweep(name, { cron, tz } | { every })` on BullMQ job schedulers.** One run per tick however many replicas run, stale schedulers removed at boot, and a failure counter, a last-success timestamp and an error hook built in.
  - **`QueuePause` and graceful shutdown.** A pause never shortens a longer one that is running, and `installGracefulShutdown(app)` drains workers (bounded) before the app closes, then closes the queues and the producer connection, flushes telemetry and re-raises the signal.
  - **Telemetry without vendor dependencies.** `prometheusMetrics(promClient)`, `openTelemetryTracing(otelApi)` and `sentryReporter(Sentry)` adapt the vendor module you already have.

  </details>
