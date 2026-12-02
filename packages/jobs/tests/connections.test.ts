import { describe, expect, it, vi } from 'vitest';

import {
  closeRedisClient,
  describeConnection,
  producerConnectionOptions,
  resolveConnection,
  workerConnectionOptions,
  type ClosableRedis,
} from '../src/connections';
import { parseRedisUrl } from '../src/redis-url';

const base = { host: 'cache.example.com', port: 6380, password: 'p', db: 2 };

describe('connection policies', () => {
  it('makes producers fail fast and keeps the whole URL', () => {
    expect(producerConnectionOptions(base, 1_500)).toEqual({
      ...base,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 1_500,
      keepAlive: 30_000,
    });
  });

  it('gives workers the never-give-up policy BullMQ requires', () => {
    expect(workerConnectionOptions(base)).toEqual({
      ...base,
      maxRetriesPerRequest: null,
      enableOfflineQueue: true,
      keepAlive: 30_000,
    });
  });
});

function client(
  status: string,
  quit: () => Promise<unknown>,
): ClosableRedis & { disconnect: ReturnType<typeof vi.fn> } {
  return { status, quit, disconnect: vi.fn() } as never;
}

describe('closeRedisClient', () => {
  it('quits a ready client', async () => {
    const c = client('ready', () => Promise.resolve('OK'));

    await expect(closeRedisClient(c, 100)).resolves.toBe('quit');
    expect(c.disconnect).not.toHaveBeenCalled();
  });

  it('drops a client whose QUIT never returns, within the bound', async () => {
    const c = client('ready', () => new Promise(() => undefined));

    await expect(closeRedisClient(c, 20)).resolves.toBe('dropped');
    expect(c.disconnect).toHaveBeenCalledOnce();
  });

  it('drops a reconnecting client and disconnects one that never connected', async () => {
    await expect(closeRedisClient(client('reconnecting', vi.fn()), 20)).resolves.toBe('dropped');
    await expect(closeRedisClient(client('wait', vi.fn()), 20)).resolves.toBe('not-connected');

    await expect(
      closeRedisClient(
        client('ready', () => Promise.reject(new Error('x'))),
        20,
      ),
    ).resolves.toBe('dropped');
  });
});

describe('resolveConnection', () => {
  const url = 'redis://app:s3cret@cache.example.com:6380/4';

  it('is the URL alone when there is no connection object (redisUrl stays valid)', () => {
    expect(resolveConnection(url)).toEqual(parseRedisUrl(url));
    expect(resolveConnection(url, {})).toEqual(parseRedisUrl(url));
  });

  it('turns TLS on for a redis:// URL and keeps everything else from the URL', () => {
    const resolved = resolveConnection(url, { tls: { ca: 'CA', cert: 'CERT', key: 'KEY' } });

    expect(resolved).toEqual({
      ...parseRedisUrl(url),
      tls: { ca: 'CA', cert: 'CERT', key: 'KEY' },
    });
  });

  it('lets the TLS fields win over what rediss:// implied, and keeps the rest', () => {
    const resolved = resolveConnection('rediss://cache.example.com', {
      tls: { servername: 'redis.internal', rejectUnauthorized: false },
    });

    expect(resolved.tls).toEqual({ servername: 'redis.internal', rejectUnauthorized: false });

    expect(resolveConnection('rediss://cache.example.com', { tls: { ca: 'CA' } }).tls).toEqual({
      servername: 'cache.example.com',
      ca: 'CA',
    });
  });

  it('accepts a Buffer and an array of PEMs', () => {
    const ca = [Buffer.from('A'), 'B'];

    expect(resolveConnection(url, { tls: { ca } }).tls).toEqual({ ca });
  });

  it.each(['sentinels', 'sentinel', 'cluster', 'nodes', 'name', 'role'])(
    'refuses %s with the reason',
    (key) => {
      expect(() => resolveConnection(url, { [key]: [] } as never)).toThrow(
        /Sentinel and Cluster are not supported/u,
      );
    },
  );

  it('refuses unknown fields, a lone cert or key, and wrong types', () => {
    expect(() => resolveConnection(url, { host: 'x' } as never)).toThrow(/connection\.host/u);
    expect(() => resolveConnection(url, { tls: { cert: 'C' } })).toThrow(/together/u);
    expect(() => resolveConnection(url, { tls: { key: 'K' } })).toThrow(/together/u);
    expect(() => resolveConnection(url, { tls: { ca: 5 } as never })).toThrow(/tls\.ca/u);
    expect(() => resolveConnection(url, { tls: { ca: [] } })).toThrow(/tls\.ca/u);
    expect(() => resolveConnection(url, { tls: { servername: '' } })).toThrow(/servername/u);

    expect(() => resolveConnection(url, { tls: { rejectUnauthorized: 'no' } as never })).toThrow(
      /rejectUnauthorized/u,
    );

    expect(() => resolveConnection(url, { tls: { minVersion: 'TLSv1' } as never })).toThrow(
      /tls\.minVersion is not a supported option/u,
    );

    expect(() => resolveConnection(url, { tls: true } as never)).toThrow(/must be an object/u);
  });

  it('still validates the URL', () => {
    expect(() => resolveConnection('http://x', { tls: {} })).toThrow(/redis:\/\/ or rediss:\/\//u);
  });
});

describe('describeConnection', () => {
  it('says which TLS settings are in use and never prints a secret', () => {
    const description = describeConnection(
      resolveConnection('redis://app:s3cret@cache.example.com:6380/4', {
        tls: { ca: 'CA-PEM', cert: 'CERT-PEM', key: 'KEY-PEM', passphrase: 'phrase' },
      }),
    );

    expect(description).toEqual({
      host: 'cache.example.com',
      port: 6380,
      db: 4,
      auth: 'password',
      tls: { ca: true, clientCertificate: true, servername: undefined, rejectUnauthorized: true },
    });

    const text = JSON.stringify(description);

    for (const secret of ['s3cret', 'CA-PEM', 'CERT-PEM', 'KEY-PEM', 'phrase']) {
      expect(text).not.toContain(secret);
    }
  });

  it('reports plain connections as tls false', () => {
    expect(describeConnection(resolveConnection('redis://localhost'))).toMatchObject({
      tls: false,
      auth: 'none',
    });
  });
});
