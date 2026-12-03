---
'@noctcore/jobs': minor
---

Trim the public API to what the docs describe, and publish the stability policy: what is semver API, which stored and observable formats are promised, the support matrix and the road to 1.0.

Behaviour change: `JobsRuntime` is now an abstract class that carries only its four documented members (`queue`, `drain`, `whenSweepsScheduled`, `scheduledSweeps`); `producerConnection` and `close` are no longer part of the public type. `JobQueue` is now an interface, so `new JobQueue(...)` and `instanceof JobQueue` are gone; its `pause` member is gone too (use `pauseFor`). `JobHost` no longer carries the internal host binding in its type. These names are no longer exported: `JOBS_OPTIONS`, `ENVELOPE_KEY`, `QueuePause`, `producerConnectionOptions`, `workerConnectionOptions`. A throwing `close()` can no longer hide the configuration error that failed the boot.

Action needed: take the shared producer client from your own ioredis client or `resolveConnection()`, not from `JobsRuntime.producerConnection`; import `JobQueue` as a type (`import { type JobQueue }`; a value import no longer compiles under `verbatimModuleSyntax`), drop any `new JobQueue(...)`, `instanceof JobQueue` and `queue.pause` use and inject the queue with `@InjectQueue` or `queueToken()`; for `_jobs` use the string, it is a documented format; build your own options with `resolveConnection()` instead of `producerConnectionOptions()` or `workerConnectionOptions()`. A type that extended `JobsRuntime` or injected `JOBS_OPTIONS` has no replacement.

Docs: /reference/stability/

- New page "Stability and support": the semver statement, the persisted and observable formats that count as API (dedupe id, the `_jobs` envelope, the sweeps queue and scheduler ids, metric names and labels, span names and attributes, error reporter tags), the deprecation policy, the support matrix, the Windows shutdown limits and the 1.0 checklist.
- `UnrecoverableError` is documented as BullMQ's own class, re-exported unchanged.
- Docs fixes: the connections page says which log line uses `describeConnection`, the sweeps page words the 30 February case as the parser refuses it, the shutdown page gives the real worst-case drain (`drainTimeoutMs` plus 2 s hand-back plus 1 s record grace), and the timeouts page says a timeout above `MAX_JOB_TIMEOUT` throws at boot.
