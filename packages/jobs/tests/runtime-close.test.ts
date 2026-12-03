import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JobsRuntimeImpl } from '../src/jobs.runtime';

interface Internals {
  queues: Map<string, { name: string; bull: { close(): Promise<void> } }>;
}

function build(): JobsRuntimeImpl {
  return new JobsRuntimeImpl(
    { redisUrl: 'redis://127.0.0.1:1' },
    { getProviders: () => [] } as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('JobsRuntime close', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('moves on when a queue close never settles, within the queue close bound', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const runtime = build();
    const stuckClose = vi.fn(() => new Promise<void>(() => undefined));
    const healthyClose = vi.fn(() => Promise.resolve());

    const internals = runtime as unknown as Internals;

    internals.queues.set('stuck', { name: 'stuck', bull: { close: stuckClose } });
    internals.queues.set('healthy', { name: 'healthy', bull: { close: healthyClose } });

    const started = performance.now();

    await runtime.onApplicationShutdown();

    const elapsed = performance.now() - started;

    // QUEUE_CLOSE_TIMEOUT_MS is 2 s, and the never-connected producer quits at
    // once. Without the bound this test never resolves (vitest times it out).
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(2_000 + 1_500);
    expect(stuckClose).toHaveBeenCalledTimes(1);
    expect(healthyClose).toHaveBeenCalledTimes(1);

    expect(warn).toHaveBeenCalledWith('Queues did not close in time; moving on', {
      queues: ['stuck', 'healthy'],
    });

    runtime.producerConnection.disconnect();
  }, 10_000);
});
