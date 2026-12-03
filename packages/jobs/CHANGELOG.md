# @noctcore/jobs

## 0.4.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-03.3](https://github.com/noctcore/jobs/releases/tag/2026-12-03.3).

### Minor Changes

- Bound the shutdown helper's flush and the queue close, and lower the default drain timeout to 15 s so a shutdown with Redis gone keeps a margin under the deadline. ([#31](https://github.com/noctcore/jobs/pull/31), [docs](https://noctcore.github.io/jobs/guides/shutdown/))

  **Behaviour change:** the default `shutdown.drainTimeoutMs` is 15 s instead of 20 s, so running jobs get 5 s less to finish before they are aborted and handed back. `flush` now gets the time left before `deadlineMs`, and at least 1 s, then is abandoned with a logged error, so a hanging flush no longer keeps the process alive until SIGKILL. Closing the queues is cut off after 2 s. Exit codes and the signal re-raise are unchanged.

  **Action needed:** if jobs rely on the 20 s drain, set `shutdown.drainTimeoutMs: 20_000` and raise `deadlineMs` (and your orchestrator's grace period) by 5 s; otherwise nothing.

## 0.3.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-03.2](https://github.com/noctcore/jobs/releases/tag/2026-12-03.2).

### Minor Changes

- Trim the public API to what the docs describe, and publish the stability policy: what is semver API, which stored and observable formats are promised, the support matrix and the road to 1.0. ([#28](https://github.com/noctcore/jobs/pull/28), [docs](https://noctcore.github.io/jobs/reference/stability/))

  **Behaviour change:** `JobsRuntime` is now an abstract class that carries only its four documented members (`queue`, `drain`, `whenSweepsScheduled`, `scheduledSweeps`); `producerConnection` and `close` are no longer part of the public type. `JobQueue` is now an interface, so `new JobQueue(...)` and `instanceof JobQueue` are gone; its `pause` member is gone too (use `pauseFor`). `JobHost` no longer carries the internal host binding in its type. These names are no longer exported: `JOBS_OPTIONS`, `ENVELOPE_KEY`, `QueuePause`, `producerConnectionOptions`, `workerConnectionOptions`. A throwing `close()` can no longer hide the configuration error that failed the boot.

  **Action needed:** take the shared producer client from your own ioredis client or `resolveConnection()`, not from `JobsRuntime.producerConnection`; import `JobQueue` as a type (`import { type JobQueue }`; a value import no longer compiles under `verbatimModuleSyntax`), drop any `new JobQueue(...)`, `instanceof JobQueue` and `queue.pause` use and inject the queue with `@InjectQueue` or `queueToken()`; for `_jobs` use the string, it is a documented format; build your own options with `resolveConnection()` instead of `producerConnectionOptions()` or `workerConnectionOptions()`. A type that extended `JobsRuntime` or injected `JOBS_OPTIONS` has no replacement.

## 0.2.0

Release notes for the publish run with this version, with every package it published and the full text of each entry: [2026-12-03](https://github.com/noctcore/jobs/releases/tag/2026-12-03).

### Minor Changes

- Fail fast on configuration, and accept TLS settings. ([#21](https://github.com/noctcore/jobs/pull/21), [docs](https://noctcore.github.io/jobs/guides/connections/))

  **Behaviour change:** the `ioredis` peer range is now `>=5.4.0 <6` (it was `>=5.4.0 <7`). ioredis 6 fails the typecheck of this package and was never tested.

  **Action needed:** stay on ioredis 5 until a later release supports 6.

- Bound every job attempt and sweep tick with a timeout, hand running jobs back at shutdown, and report every final failure exactly once, stalled jobs included. ([#22](https://github.com/noctcore/jobs/pull/22), [docs](https://noctcore.github.io/jobs/guides/timeouts/))

  **Behaviour change:** `timeout` is now required in every queue policy; a policy without it does not compile and throws at boot. A handler that never returns used to hold its worker slot until the process died; past the timeout the job's new `signal` aborts, the slot is freed, and the attempt fails with a `JobTimeoutError` that is retried per the policy like any other failure. At the drain timeout, running jobs and sweep ticks are aborted and handed back to the queue without spending an attempt, instead of being abandoned to come back as stalled. `sweeps.concurrency` now defaults to the number of declared sweeps instead of 1, and a tick of a sweep whose previous tick is still running in the same process is skipped with a warning. `prometheusMetrics` adds a `reason` label to `jobs_job_failures_total` and `jobs_sweep_failures_total`, so each existing series splits by reason.

  **Action needed:** add `timeout` to every `defineQueue` policy, the longest time a healthy attempt can take with room (for example `timeout: '30s'`); until you know, `timeout: MAX_JOB_TIMEOUT` (one day) is the closest to the old unbounded behaviour. Pass `job.signal` to the calls a handler makes (`fetch(url, { signal: job.signal })`) and keep handlers idempotent: a handler that ignores the signal keeps running beside the retry, and a warning names any handler still running 5 seconds after its abort. Test code that builds a `JobOf<...>` by hand needs a `signal` too. Set `sweeps.concurrency: 1` to keep the old serial sweeps. In alerts and dashboards that match the failure series exactly, aggregate the reason away (`sum without (reason) (...)` or `sum by (queue, job, final) (...)`) or use the new label.

### Patch Changes

- Point the package homepage and README at the new [docs site](https://noctcore.github.io/jobs/). ([#5](https://github.com/noctcore/jobs/pull/5))

## 0.1.0

### Minor Changes

- [`92adca5`](https://github.com/noctcore/jobs/commit/92adca54281e624d09ce7371869697a6861f5648) Thanks [@Shironex](https://github.com/Shironex)! - First release: BullMQ 6 for NestJS with the safe choice made the default.
  
  > **Pre-1.0.** The API may change between minor versions. Pin an exact version.
  
  ### Highlights
  
  - **Policies that refuse unsafe options at compile time.** `defineQueue(name, policy)` requires attempts, a jittered backoff (`expo()` or `fixed()`), bounded retention for completed and failed jobs, and a concurrency. One attempt has to be spelled `'once'`; unbounded retention, retries without a backoff and a backoff without jitter do not type-check.
  - **Dedupe is a required choice on every enqueue.** `queue.add(name, data, { dedupe })` takes `dedupe.window(key, ttl)`, `dedupe.until(key)`, `dedupe.debounce(key, wait)` or `dedupe.none()`. Keys are hashed with SHA-256, a colon is refused, and there is no caller-built `jobId`, so a dedupe never depends on how long a job is retained.
  - **Two Redis connection policies.** Producers fail fast (no offline queue, one retry, a command timeout, and an immediate refusal while an outage is known), so a request never hangs on an enqueue. Workers keep BullMQ's never-give-up policy. Every connection is built from the whole `redisUrl`: password, username, db and TLS included.
  - **`@Worker(queue)` with a `JobHost` base.** Typed jobs, the producer's context and trace carried into the worker, a span per attempt, duration and failure metrics, `onFinalFailure` called once when a job fails for good, and errors classified as retryable or fatal.
  - **`@Sweep(name, { cron, tz } | { every })` on BullMQ job schedulers.** One run per tick however many replicas run, stale schedulers removed at boot, and a failure counter, a last-success timestamp and an error hook built in.
  - **`QueuePause` and graceful shutdown.** A pause never shortens a longer one that is running, and `installGracefulShutdown(app)` drains workers (bounded) before the app closes, then closes the queues and the producer connection, flushes telemetry and re-raises the signal.
  - **Telemetry without vendor dependencies.** `prometheusMetrics(promClient)`, `openTelemetryTracing(otelApi)` and `sentryReporter(Sentry)` adapt the vendor module you already have.
