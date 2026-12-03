---
'@noctcore/jobs': minor
---

Fail fast on configuration, and accept TLS settings.

Behaviour change: the `ioredis` peer range is now `>=5.4.0 <6` (it was `>=5.4.0 <7`). ioredis 6 fails the typecheck of this package and was never tested.

Action needed: stay on ioredis 5 until a later release supports 6.

Docs: /guides/connections/

- A sweep with an invalid cron pattern or an unknown time zone now fails the boot with an error that names the sweep, the field and the value. Before, it was retried as if Redis were down, so the app booted after 5 s with a "Redis did not answer" warning and every sweep declared after the bad one was never scheduled. A pattern that can never fire is refused too.
- `prometheusMetrics(promClient)` compiles against the real `prom-client` 15 module without a cast. The `registers` option is now typed `readonly object[]` (it was `unknown[]`).
- New `connection` option beside `redisUrl`: `connection.tls` takes `ca`, `cert`, `key`, `passphrase`, `servername` and `rejectUnauthorized`, validated at boot and applied to the producer and every worker connection. `redisUrl` alone works as before. Sentinel and Cluster settings are refused with an error that gives the reason, and are documented non-goals. New exports: `resolveConnection`, `describeConnection` and the `RedisConnectionOptions`, `RedisTlsOptions` and `PemInput` types.
