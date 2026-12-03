---
'@noctcore/jobs': minor
---

Bound the shutdown helper's flush and the queue close, and lower the default drain timeout to 15 s so a shutdown with Redis gone keeps a margin under the deadline.

Behaviour change: the default `shutdown.drainTimeoutMs` is 15 s instead of 20 s, so running jobs get 5 s less to finish before they are aborted and handed back. `flush` now gets the time left before `deadlineMs`, and at least 1 s, then is abandoned with a logged error, so a hanging flush no longer keeps the process alive until SIGKILL. Closing the queues is cut off after 2 s. Exit codes and the signal re-raise are unchanged.

Action needed: if jobs rely on the 20 s drain, set `shutdown.drainTimeoutMs: 20_000` and raise `deadlineMs` (and your orchestrator's grace period) by 5 s; otherwise nothing.

Docs: /guides/shutdown/
