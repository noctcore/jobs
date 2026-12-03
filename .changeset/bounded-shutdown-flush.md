---
'@noctcore/jobs': patch
---

Bound the shutdown helper's telemetry flush, so a flush that never answers no longer keeps the process alive until SIGKILL.

Behaviour change: `flush` now gets the time left before `deadlineMs`, and at least 1 s, then is abandoned with a logged error. A shutdown that hit the deadline therefore leaves up to 1 s after it, still with exit code 1. Exit codes and the signal re-raise are unchanged. `worker.close(true)` was checked against a Redis that stops answering and was already bounded.

Docs: /guides/shutdown/
