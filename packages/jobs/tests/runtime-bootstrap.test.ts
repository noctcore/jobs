import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JobsRuntimeImpl } from '../src/jobs.runtime';

interface Internals {
  scheduleSweeps(runWorkers: boolean): Promise<void>;
  close(): Promise<void>;
}

function build(): JobsRuntimeImpl {
  const discovery = { getProviders: () => [] };

  return new JobsRuntimeImpl(
    { redisUrl: 'redis://127.0.0.1:1' },
    discovery as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('JobsRuntime onApplicationBootstrap', () => {
  const runtimes: JobsRuntimeImpl[] = [];

  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.producerConnection.disconnect();

    vi.restoreAllMocks();
  });

  it('rethrows the configuration error when closing fails too', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const runtime = build();

    runtimes.push(runtime);

    const internals = runtime as unknown as Internals;
    const configError = new Error('invalid cron pattern');

    vi.spyOn(internals, 'scheduleSweeps').mockRejectedValue(configError);
    vi.spyOn(internals, 'close').mockRejectedValue(new Error('redis went away'));

    await expect(runtime.onApplicationBootstrap()).rejects.toBe(configError);
  });

  it('still closes the runtime before rethrowing', async () => {
    const runtime = build();

    runtimes.push(runtime);

    const internals = runtime as unknown as Internals;
    const configError = new Error('duplicate sweep');

    vi.spyOn(internals, 'scheduleSweeps').mockRejectedValue(configError);

    const close = vi.spyOn(internals, 'close').mockResolvedValue(undefined);

    await expect(runtime.onApplicationBootstrap()).rejects.toBe(configError);
    expect(close).toHaveBeenCalledOnce();
  });
});
