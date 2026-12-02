import type { INestApplicationContext } from '@nestjs/common';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import {
  JobHost,
  dedupe,
  Worker,
  defineQueue,
  queueToken,
  resolveConnection,
  type JobOf,
  type JobQueue,
} from '../../src';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';
import { hasOpenssl, startTlsFront, type TlsFront } from '../support/tls-proxy';

type Jobs = { ping: { n: number } };

const pings = defineQueue<Jobs>('tls-pings', {
  attempts: 'once',
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

let front: TlsFront | undefined;
let app: INestApplicationContext | undefined;
let prefix = '';

function tls(): TlsFront {
  if (front === undefined) throw new Error('the TLS front is not running');

  return front;
}

// Without openssl the suite cannot make certificates: skip locally, but never
// pass silently where the services are required.
const run = hasOpenssl() || process.env['JOBS_REQUIRE_SERVICES'] === '1';

describeRedis('TLS connection settings', () => {
  beforeAll(async () => {
    if (!run) return;

    front = await startTlsFront(new URL(redisUrl()));
  });

  afterAll(async () => {
    await front?.stop();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await dropPrefix(redisUrl(), prefix);
  });

  it.runIf(run)(
    'connects producer and worker with a private CA and a client certificate',
    async () => {
      prefix = uniquePrefix();

      const handled: number[] = [];

      @Worker(pings)
      class PingWorker extends JobHost<typeof pings> {
        async handle(job: JobOf<Jobs>): Promise<void> {
          handled.push(job.data.n);
        }
      }

      app = await bootApp({
        options: {
          redisUrl: tls().url,
          prefix,
          connection: { tls: { ca: tls().ca, ...tls().client } },
        },
        queues: [pings],
        providers: [PingWorker],
      });

      const queue = app.get<JobQueue<Jobs>>(queueToken(pings));

      await queue.add('ping', { n: 7 }, { dedupe: dedupe.none() });
      await waitFor(() => handled.length === 1, 10_000);
      expect(handled).toEqual([7]);
    },
  );

  it.runIf(run)('connects a plain redis:// URL when connection.tls turns TLS on', async () => {
    const url = new URL(tls().url.replace('rediss:', 'redis:'));

    const base = resolveConnection(url.toString(), {
      tls: { ca: tls().ca, ...tls().client },
    });

    const client = new Redis({ ...base, lazyConnect: true, maxRetriesPerRequest: 0 });

    try {
      await client.connect();
      expect(await client.ping()).toBe('PONG');
    } finally {
      client.disconnect();
    }
  });

  it.runIf(run)('refuses a server whose CA is not trusted', async () => {
    const base = resolveConnection(tls().url, { tls: { ca: tls().strangerCa, ...tls().client } });
    const client = new Redis({ ...base, lazyConnect: true, retryStrategy: () => null });

    client.on('error', () => undefined);

    try {
      await expect(client.connect()).rejects.toThrow();
    } finally {
      client.disconnect();
    }
  });

  it.runIf(run)('refuses a client without the certificate the server asks for', async () => {
    const base = resolveConnection(tls().url, { tls: { ca: tls().ca } });
    const client = new Redis({ ...base, lazyConnect: true, retryStrategy: () => null });

    client.on('error', () => undefined);

    try {
      // TLS 1.3 reports a rejected client certificate on the first command.
      await expect(client.connect().then(() => client.ping())).rejects.toThrow();
    } finally {
      client.disconnect();
    }
  });

  it.runIf(run)(
    'accepts any certificate with rejectUnauthorized false, and a server name override',
    async () => {
      const base = resolveConnection('rediss://127.0.0.1:' + String(tls().port), {
        tls: { ...tls().client, servername: 'localhost', rejectUnauthorized: false },
      });

      const client = new Redis({ ...base, lazyConnect: true });

      try {
        await client.connect();
        expect(await client.ping()).toBe('PONG');
      } finally {
        client.disconnect();
      }

      // Connect by IP with the name the certificate carries.
      const named = resolveConnection('rediss://127.0.0.1:' + String(tls().port), {
        tls: { ca: tls().ca, ...tls().client, servername: 'localhost' },
      });

      const second = new Redis({ ...named, lazyConnect: true });

      try {
        await second.connect();
        expect(await second.ping()).toBe('PONG');
      } finally {
        second.disconnect();
      }
    },
  );
});
