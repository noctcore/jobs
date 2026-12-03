---
title: Fail-fast enqueue and connections
description: Why producers and workers get opposite Redis policies on separate connections, how add() refuses during an outage, and how the Redis URL is parsed.
---

BullMQ wants opposite Redis policies from its two sides, so they get two connections.

## Producers fail fast

Every `queue.add()` runs on the producer connection, often on a request path. With ioredis's
defaults a command sent while Redis is down is queued offline and retried, so a sign-up or a
password reset hangs for the whole outage and the caller's error path never runs.

The producer connection:

- has no offline queue, so a command is rejected at once while Redis is unreachable;
- retries a command that was in flight when the connection dropped once, then gives up;
- bounds every command with a timeout (`producer.commandTimeoutMs`, 3000 ms by default), for a Redis
  that accepted the connection and never answers;
- keeps TCP keepalive at 30 s, so a dead peer on an idle socket is noticed in seconds.

On top of that, `add()` checks the connection first: while an outage is known it refuses at once,
and every `add()` as a whole is bounded by the same timeout. BullMQ waits for a connection's first
`ready` without a bound, so with Redis unreachable at boot (or a wrong password) a plain `add()`
would hang forever.

A refused or timed-out `add()` rejects with `EnqueueUnavailableError`. Catch it where the request
can do something useful instead: return a 503, write an outbox row, or tell the user to retry.

```ts
import { EnqueueUnavailableError } from '@noctcore/jobs';

try {
  await this.mail.add('welcome', { userId }, { dedupe: dedupe.window(['welcome', userId], '1d') });
} catch (error) {
  if (error instanceof EnqueueUnavailableError) throw new ServiceUnavailableException();
  throw error;
}
```

## Workers wait it out

Workers keep BullMQ's required `maxRetriesPerRequest: null` (its blocking reads must never be cut off
by a retry limit) and the offline queue, so they simply resume when Redis comes back. Each worker
builds its own connections from options and closes them itself.

## The whole URL, every time

Connections are parsed from the whole `redisUrl`: user, password, database number and TLS. A
connection built from host and port alone silently drops the rest. `rediss://` turns TLS on.

```
redis://user:pass@host:6379/2
rediss://default:pass@redis.example.com:6380
```

`parseRedisUrl(url)` and `redactRedisUrl(url)` are exported for your own clients and logs.

Never use ioredis's `keyPrefix` with BullMQ; set `prefix` on the module instead (default `bull`).

## TLS: a private CA, a client certificate

`rediss://` turns TLS on with the URL's host as the server name and the system's trusted CAs. For a
private CA, a client certificate or a different server name, add a `connection` object beside
`redisUrl`:

```ts
import { readFileSync } from 'node:fs';

JobsModule.forRoot({
  redisUrl: 'rediss://default:pass@redis.internal:6380/2',
  connection: {
    tls: {
      ca: readFileSync('/etc/redis/ca.crt'),
      cert: readFileSync('/etc/redis/client.crt'),
      key: readFileSync('/etc/redis/client.key'),
      servername: 'redis.internal',
    },
  },
});
```

| `connection.tls` field | |
| --- | --- |
| `ca` | The authority that signed the server's certificate: a PEM string, a Buffer, or an array of them |
| `cert`, `key` | The client certificate and its private key, for a Redis with `tls-auth-clients`. Given together |
| `passphrase` | The passphrase of an encrypted `key` |
| `servername` | The name the server's certificate must match. Defaults to the URL's host; set it when you connect by IP |
| `rejectUnauthorized` | `false` accepts any certificate (logged as a warning at boot). Defaults to `true`; do not turn it off in production |

Precedence: `redisUrl` is the source of host, port, user, password and db, and `redis://` and
`rediss://` stay valid on their own. `connection.tls` turns TLS on even for a `redis://` URL, and its
fields win over what a `rediss://` URL implied. The same settings reach the producer connection and
every worker connection, and the fail-fast and never-give-up policies above apply on top. A wrong
value (an unknown field, a `cert` without a `key`, a non-PEM `ca`) fails the boot with the field name.

The producer's outage warning describes the connection with `describeConnection(options)`: host,
port, db, whether a password is set and which TLS settings are in use, never a password, a key or a
certificate. Nothing is logged about the connection at boot except the `rejectUnauthorized: false`
warning above. `resolveConnection(redisUrl, connection)` is exported if you need the same ioredis
options for your own client, and `describeConnection` is its safe-to-log companion: log what it
returns, never the options themselves.

## Sentinel and Cluster are not supported

A `connection` with `sentinels`, `cluster`, `nodes`, `name` or `role` is refused at boot, not
ignored. In Cluster every key of a queue must land in one hash slot, which needs a `prefix` wrapped
in a hash tag (`{app}`) that nothing here validates; Sentinel needs failover-aware connections that
the producer and worker policies have not been written or tested for. Both are non-goals until an
app needs them. Point `redisUrl` at a single endpoint: a managed primary address, or a TCP proxy that
follows the primary.

## Supported ioredis

The peer range is ioredis 5 (`>=5.4.0 <6`). ioredis 6 changes its option types and is not supported
until an app moves to it; CI tests the oldest 5.4.0 and the newest 5.x.

## Redis requirements

Redis must run with `maxmemory-policy noeviction`, as BullMQ requires: an evicted key can lose a job
or a lock.
