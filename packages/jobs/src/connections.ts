import { Redis, type RedisOptions } from 'ioredis';

import { parseRedisUrl } from './redis-url';

/**
 * BullMQ wants opposite Redis policies from its two sides, so they get two
 * connections.
 *
 * PRODUCERS (every `queue.add()`, often on a request path) fail fast:
 * `enableOfflineQueue: false` rejects a command at once while Redis is
 * unreachable, a bounded `maxRetriesPerRequest` gives up on one that was in
 * flight when the connection dropped, and `commandTimeout` bounds a command
 * sent to a Redis that accepted the connection and never answers. On the worker
 * policy ioredis holds the command and retries it forever, so a sign-up or a
 * password reset hangs for the whole outage and the caller's error path never
 * runs.
 *
 * WORKERS keep BullMQ's required `maxRetriesPerRequest: null` (its blocking
 * reads must never be cut off by a retry limit) and the offline queue, so they
 * simply resume when Redis comes back. Workers get options rather than a
 * client, so each Worker owns its connections and closes them itself.
 */

/** Default bound on one producer command, in milliseconds. */
export const DEFAULT_PRODUCER_COMMAND_TIMEOUT_MS = 3_000;

/** How often a producer command is retried across reconnects before it fails. */
const PRODUCER_MAX_RETRIES_PER_REQUEST = 1;

/** TCP keepalive, so a dead peer on an idle socket is noticed in seconds, not hours. */
const KEEPALIVE_MS = 30_000;

/** The options of the connection every queue (producer) shares. */
export function producerConnectionOptions(
  base: RedisOptions,
  commandTimeoutMs: number,
): RedisOptions {
  return {
    ...base,
    enableOfflineQueue: false,
    maxRetriesPerRequest: PRODUCER_MAX_RETRIES_PER_REQUEST,
    commandTimeout: commandTimeoutMs,
    keepAlive: KEEPALIVE_MS,
  };
}

/** The options each worker builds its own connections from. */
export function workerConnectionOptions(base: RedisOptions): RedisOptions {
  return {
    ...base,
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    keepAlive: KEEPALIVE_MS,
  };
}

/** The producer client. Construct it once per process and share it. */
export function createProducerConnection(base: RedisOptions, commandTimeoutMs: number): Redis {
  return new Redis(producerConnectionOptions(base, commandTimeoutMs));
}

/** How a client ended when it was closed. */
export type RedisCloseOutcome = 'quit' | 'not-connected' | 'dropped';

/** The part of an ioredis client `closeRedisClient` needs. */
export type ClosableRedis = Pick<Redis, 'status' | 'quit' | 'disconnect'>;

const NOT_CONNECTED = new Set(['wait', 'end']);

/**
 * Quits one client within `timeoutMs`, and drops its socket when it cannot.
 * Never rejects. A healthy Redis answers QUIT in milliseconds; a client whose
 * Redis is gone never gets the reply (and one in a reconnect loop would hold
 * QUIT forever), so without the bound a shutdown waits out the orchestrator's
 * grace period and ends in a SIGKILL.
 */
export async function closeRedisClient(
  client: ClosableRedis,
  timeoutMs: number,
): Promise<RedisCloseOutcome> {
  if (NOT_CONNECTED.has(client.status)) {
    client.disconnect();

    return 'not-connected';
  }

  if (client.status !== 'ready') {
    client.disconnect();

    return 'dropped';
  }

  let timer: NodeJS.Timeout | undefined;

  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref();
  });

  const quit = client.quit().then(
    () => 'quit' as const,
    () => 'failed' as const,
  );

  const result = await Promise.race([quit, timedOut]);

  clearTimeout(timer);

  if (result === 'quit') return 'quit';

  client.disconnect();

  return 'dropped';
}

/** A PEM value: the text, its bytes, or several (a CA chain given as separate files). */
export type PemInput = string | Buffer | readonly (string | Buffer)[];

/**
 * TLS settings for the Redis connection, applied on top of the URL.
 *
 * Giving this object turns TLS on even for a `redis://` URL. A `rediss://` URL
 * already turns it on (with the URL's host as the server name); the fields
 * here add to that and win where both say something.
 */
export interface RedisTlsOptions {
  /** The certificate authority (or authorities) that signed the server's certificate. */
  readonly ca?: PemInput;
  /** The client certificate, for a Redis that asks for one (`tls-auth-clients`). Needs `key`. */
  readonly cert?: PemInput;
  /** The private key of `cert`. Needs `cert`. */
  readonly key?: PemInput;
  /** The passphrase of an encrypted `key`. */
  readonly passphrase?: string;
  /**
   * The name the server's certificate must match. Defaults to the URL's host;
   * set it when you connect by IP or through a tunnel.
   */
  readonly servername?: string;
  /**
   * Set to false to accept any certificate. That turns off the check that
   * stops someone in the middle reading the traffic; use it only to get past a
   * broken test setup, never in production. Defaults to true.
   */
  readonly rejectUnauthorized?: boolean;
}

/**
 * The connection settings that a Redis URL cannot carry. The URL stays the
 * source of host, port, credentials and db; this object adds to it.
 *
 * Sentinel and Cluster are refused (see `resolveConnection`).
 */
export interface RedisConnectionOptions {
  readonly tls?: RedisTlsOptions;
}

const TLS_KEYS = ['ca', 'cert', 'key', 'passphrase', 'servername', 'rejectUnauthorized'] as const;

/** Keys of `connection` that name a topology this package does not support. */
const TOPOLOGY_KEYS = new Set(['sentinel', 'sentinels', 'cluster', 'nodes', 'name', 'role']);

const PEM_HINT = 'a PEM string, a Buffer, or an array of them';

function isPem(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';

  return Buffer.isBuffer(value);
}

function assertPem(field: string, value: unknown): void {
  const items: unknown[] = Array.isArray(value) ? value : [value];

  if (items.length === 0 || !items.every(isPem)) {
    throw new TypeError(`connection.tls.${field} must be ${PEM_HINT}.`);
  }
}

function toTlsOptions(tls: unknown): NonNullable<RedisOptions['tls']> {
  if (tls === null || typeof tls !== 'object' || Array.isArray(tls)) {
    throw new TypeError('connection.tls must be an object.');
  }

  const given = tls as Record<string, unknown>;

  for (const key of Object.keys(given)) {
    if (!(TLS_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(
        `connection.tls.${key} is not a supported option (supported: ${TLS_KEYS.join(', ')}).`,
      );
    }
  }

  for (const field of ['ca', 'cert', 'key'] as const) {
    if (given[field] !== undefined) assertPem(field, given[field]);
  }

  if ((given['cert'] === undefined) !== (given['key'] === undefined)) {
    throw new TypeError('connection.tls.cert and connection.tls.key must be given together.');
  }

  for (const field of ['passphrase', 'servername'] as const) {
    const value = given[field];

    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError(`connection.tls.${field} must be a non-empty string.`);
    }
  }

  const rejectUnauthorized = given['rejectUnauthorized'];

  if (rejectUnauthorized !== undefined && typeof rejectUnauthorized !== 'boolean') {
    throw new TypeError('connection.tls.rejectUnauthorized must be true or false.');
  }

  const options: Record<string, unknown> = {};

  for (const key of TLS_KEYS) {
    if (given[key] !== undefined)
      options[key] = Array.isArray(given[key]) ? [...(given[key] as unknown[])] : given[key];
  }

  return options;
}

/**
 * The base ioredis options of every connection: the URL first, then
 * `connection` on top. Throws at boot on anything it cannot honour.
 *
 * Precedence: `redisUrl` gives host, port, username, password, db and (for
 * `rediss://`) TLS with the host as server name. `connection.tls` turns TLS on
 * and its fields win over what the URL implied.
 *
 * Sentinel and Cluster are refused, not ignored. In Cluster every key of a queue
 * must land in one hash slot, which needs a `prefix` wrapped in a hash tag
 * (`{app}`); nothing here validates or defaults that, and a silent fallback
 * to one node would hide the misconfiguration until a failover. Sentinel
 * needs failover-aware connections, and the producer fail-fast and worker
 * never-give-up policies are written and tested for one endpoint. Use a
 * single endpoint (a managed primary address, or a TCP proxy that follows
 * the primary).
 */
export function resolveConnection(
  redisUrl: string,
  connection?: RedisConnectionOptions,
): RedisOptions {
  const base = parseRedisUrl(redisUrl);

  if (connection === undefined) return base;

  if (connection === null || typeof connection !== 'object' || Array.isArray(connection)) {
    throw new TypeError('connection must be an object.');
  }

  const given = connection as Record<string, unknown>;

  for (const key of Object.keys(given)) {
    if (TOPOLOGY_KEYS.has(key)) {
      throw new TypeError(
        `connection.${key}: Redis Sentinel and Cluster are not supported. Queue keys need a single hash slot and the connection policies assume one endpoint. Point redisUrl at a single Redis endpoint.`,
      );
    }

    if (key !== 'tls') {
      throw new TypeError(`connection.${key} is not a supported option (supported: tls).`);
    }
  }

  if (given['tls'] === undefined) return base;

  const tls = toTlsOptions(given['tls']);

  return { ...base, tls: { ...(base.tls ?? {}), ...tls } };
}

/**
 * A description of the connection that is safe to log: where it points and
 * which TLS settings are in use, never a password, a key or a certificate.
 */
export function describeConnection(options: RedisOptions): Record<string, unknown> {
  const tls = options.tls as Record<string, unknown> | undefined;

  return {
    host: options.host,
    port: options.port,
    db: options.db ?? 0,
    auth: options.password !== undefined ? 'password' : 'none',
    tls:
      tls === undefined
        ? false
        : {
            ca: tls['ca'] !== undefined,
            clientCertificate: tls['cert'] !== undefined,
            servername: tls['servername'],
            rejectUnauthorized: tls['rejectUnauthorized'] !== false,
          },
  };
}
