---
title: Stability and support
description: What @noctcore/jobs promises across releases, which stored and observable formats count as API, how deprecations work, what is supported, and what must be true before 1.0.
---

`@noctcore/jobs` follows [semantic versioning](https://semver.org/). This page says what that covers,
because a job library is more than its TypeScript types: it writes to Redis and to your dashboards.

Until 1.0, a minor release (0.x) may contain breaking changes, and each one is called out in the
[changelog](/jobs/changelog/) with a migration line. A patch release (0.x.y) never breaks anything
documented. From 1.0 on, a breaking change waits for a major release.

## What counts as public API

- **The root exports of `@noctcore/jobs`.** Everything the package exports from its entry point is
  public. Nothing else is: deep imports into `dist/` are not supported, and `package.json`'s
  `exports` map is the whole surface. The built declarations are committed as an API report
  (`api/jobs.index.api.txt`) that CI compares against the build, so a change to the public surface
  shows up in a pull request.
- **`JobsRuntime` is its four documented members and nothing else:** `queue(definition)`,
  `drain(timeoutMs?)`, `whenSweepsScheduled()` and `scheduledSweeps`. `JobQueue` is a type you
  receive from DI (`@InjectQueue`, `queueToken`, `runtime.queue`); you do not construct it.
- **Behaviour the guides document**, such as dedupe windows, retry and retention semantics, the
  timeout and drain rules and the shutdown sequence.
- **The persisted and observable formats below.**

Not public: log messages and their fields (they are for people, and may be reworded in any release),
the exact text of error messages (match on the error class and its `name`, never on the message),
BullMQ's own keys beyond what is listed below, and everything under `src/`.

## Persisted and observable formats are API

Changing any of these after 1.0 would break live Redis state, dashboards or alerts, so each is part of
the promise. A change is a breaking change, announced with a migration line.

### In Redis

| What | Format |
| --- | --- |
| Dedupe id | The lowercase hex SHA-256 of the key's parts joined with a NUL character, stored as the BullMQ `deduplication` id. Parts are non-empty strings without a colon or a NUL; the NUL-joined key, separators included, is at most 1024 characters |
| Job data envelope | One reserved key, `_jobs`, in the job's data object: `{ v: 1, ctx?, trace? }`. `ctx` is a string map from your `JobContextHook`; `trace` holds only `traceparent`, `tracestate` and `baggage`. A malformed envelope (another version, extra fields) is dropped whole, and the job runs without its context. Producers reject `_jobs` in job data |
| Sweeps queue | `jobs-sweeps` by default (`sweeps.queue`) |
| Sweep scheduler id | The sweep's name. One BullMQ job scheduler per sweep, and the job it produces carries the sweep's name as its job name |
| Key prefix | `bull` by default (`prefix`), as BullMQ's |

### In your metrics (`prometheusMetrics`)

Names carry the `jobs_` prefix by default (`prefix` option); labels never change with it.

| Metric | Type | Labels |
| --- | --- | --- |
| `jobs_job_duration_seconds` | histogram | `queue`, `job`, `ok` |
| `jobs_job_failures_total` | counter | `queue`, `job`, `final`, `reason` |
| `jobs_job_stalls_total` | counter | `queue`, `job` |
| `jobs_sweep_failures_total` | counter | `sweep`, `reason` |
| `jobs_sweep_last_success_timestamp_seconds` | gauge | `sweep` |

`reason` is one of `error`, `timeout` and `stalled` for jobs, `error` and `timeout` for sweeps. The
reason unions (`FailureReason`) and the `JobsMetrics` members **may grow in a minor release**: a new
reason value or a new optional member is not a breaking change. Write alerts that tolerate a new
value, and aggregate the label away when you do not need it.

### In your traces (`openTelemetryTracing`)

| Span | Attributes |
| --- | --- |
| `jobs.process <queue>` (consumer) | `messaging.system` (`bullmq`), `messaging.destination.name`, `messaging.bullmq.job.name`, `messaging.message.id`, `messaging.bullmq.job.attempt` |
| `jobs.sweep <name>` | `jobs.sweep` |

The tracer is named `@noctcore/jobs` unless you pass `tracerName`.

### In your error reports (`sentryReporter`)

Tags: `jobs.kind` (`job` or `sweep`), plus `jobs.queue` and `jobs.job` for a job, or `jobs.sweep` for a
sweep. Extras: `jobId`, and for a job `attempt`, `maxAttempts` and your context entries. The
`FailureContext` an `ErrorReporter` receives is the same data and is typed.

### Errors

The classes `EnqueueUnavailableError`, `JobTimeoutError` and `JobShutdownError` and their `name`
values are API. `UnrecoverableError` is BullMQ's class, re-exported unchanged: its contract is
BullMQ's, and a BullMQ major that changes it changes this one with it.

## Deprecation policy

A feature that is going away is first deprecated in a minor release: it keeps working, is marked
`@deprecated` in the types with the replacement, and appears in the changelog. It is removed in the
next major release. Before 1.0 there is no such grace: a removal can happen in a minor and is called
out in the changelog with a migration line.

A fix to behaviour that was never documented, or that contradicted the guides, is a patch, even if
an app relied on the bug.

## Support matrix

| Dependency | Supported | Tested in CI |
| --- | --- | --- |
| Node.js | 22 or later (`engines.node`) | the Node that the Ubuntu and Windows runners provide; there is no pinned Node matrix yet |
| NestJS (`@nestjs/common`, `@nestjs/core`) | `>=11.0.0 <13` | 12.5.1 (the pinned dev dependency) and 11.0.0 as the floor |
| BullMQ | `>=6.3.0 <7` | 6.7.6 (pinned) and 6.3.0 as the floor |
| ioredis | `>=5.4.0 <6` | 5.11.1 (pinned) and 5.4.0 as the floor; ioredis 6 is not supported until an app moves to it |
| Redis | with `maxmemory-policy noeviction`, as BullMQ requires | 7.4 |

The package ships ESM and CommonJS builds with types for both. A new major of a peer dependency is
supported in a minor release once CI passes against it; dropping support for an old one is a
breaking change.

Sentinel and Cluster are documented non-goals, see [Connections](/jobs/guides/connections/). A
single Redis endpoint is what is supported.

## Windows

Windows is a development platform: CI runs the unit tests there, and the integration suites,
including the shutdown suite, run on Linux only. Run production workers on Linux.

`installGracefulShutdown` has these limits on Windows:

- It handles only `SIGTERM` and `SIGINT` (its `signals` option can add others, such as `SIGBREAK`,
  but none is handled by default). The console delivers `SIGINT` for Ctrl+C; Windows does not deliver
  `SIGTERM` to a Node process, so a process stopped by a service manager or `taskkill` is not
  guaranteed to run the sequence.
- After the shutdown it re-raises the signal with `process.kill(process.pid, signal)`. On Windows
  that ends the process at once rather than delivering the signal to the default handler, so do not
  rely on a POSIX exit code (`128 + n`). A failed or timed out shutdown exits with code 1 on every
  platform.

## The road to 1.0

`@noctcore/jobs` reaches 1.0 in this order: more 0.x minors for the items below, then a release
candidate (`1.0.0-rc.N`, published on the `rc` dist-tag), then 1.0. There is no target date.

1.0 waits for a real consumer to run the package in production for one release cycle: a consumer
app, with `@Sweep` and the queues, is that consumer. The release candidate is what it runs. A problem
found there is fixed in another release candidate, and the soak starts again for the parts it touched.

The checklist, kept in sync with the tracking issue
([#20](https://github.com/noctcore/jobs/issues/20)):

- [x] Required job timeouts and abortable handlers (0.2.0)
- [x] Boot checks for cron and time zone, TLS connection settings, the narrowed ioredis range (0.2.0)
- [x] Stalled and lost-lock failures reported as final failures (0.2.0)
- [x] A Prometheus adapter that takes the real client module (0.2.0)
- [x] The trimmed public API ([#16](https://github.com/noctcore/jobs/issues/16))
- [x] This page ([#18](https://github.com/noctcore/jobs/issues/18))
- [ ] Tests for the untested wiring and lifecycle paths ([#19](https://github.com/noctcore/jobs/issues/19))
- [ ] The should-have items in [#20](https://github.com/noctcore/jobs/issues/20) that are decided to
      land before 1.0
- [ ] A release candidate published on the `rc` dist-tag
- [ ] One release cycle of a consumer app running the release candidate in production, with no
      breaking change needed
- [ ] 1.0.0
