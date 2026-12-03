import { EventEmitter } from 'node:events';

import type { INestApplicationContext } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { installGracefulShutdown, shutdownGracefully } from '../src/shutdown';

function fakeApp(
  steps: string[],
  behaviour: { close?: () => Promise<void> } = {},
): INestApplicationContext {
  const runtime = {
    drain: async () => {
      steps.push('drain');

      return { drained: ['mail'], abandoned: [] };
    },
  };

  return {
    get: () => runtime,
    close:
      behaviour.close ??
      (async () => {
        steps.push('close');
      }),
  } as unknown as INestApplicationContext;
}

const quiet = { log: vi.fn(), error: vi.fn() };

describe('shutdownGracefully', () => {
  it('drains, then closes the app, then flushes', async () => {
    const steps: string[] = [];

    const report = await shutdownGracefully(fakeApp(steps), {
      logger: quiet,
      flush: async () => {
        steps.push('flush');
      },
    });

    expect(steps).toEqual(['drain', 'close', 'flush']);

    expect(report).toEqual({
      drain: { drained: ['mail'], abandoned: [] },
      closed: true,
      timedOut: false,
    });
  });

  it('reports a close that hangs past the deadline, and still flushes', async () => {
    const steps: string[] = [];
    const app = fakeApp(steps, { close: () => new Promise(() => undefined) });

    const report = await shutdownGracefully(app, {
      logger: quiet,
      deadlineMs: 30,
      flush: async () => {
        steps.push('flush');
      },
    });

    expect(report.timedOut).toBe(true);
    expect(report.closed).toBe(false);
    expect(steps).toEqual(['drain', 'flush']);
  });
});

describe('a flush that never answers', () => {
  it('is cut off by the time left before the deadline, and the run still reports', async () => {
    const started = Date.now();

    const report = await shutdownGracefully(fakeApp([]), {
      logger: quiet,
      deadlineMs: 1_500,
      flush: () => new Promise(() => undefined),
    });

    expect(report.closed).toBe(true);
    expect(report.timedOut).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('gets a short grace of its own when the sequence used the whole deadline', async () => {
    const started = Date.now();
    const logger = { log: vi.fn(), error: vi.fn() };

    const report = await shutdownGracefully(
      fakeApp([], { close: () => new Promise(() => undefined) }),
      {
        logger,
        deadlineMs: 100,
        flush: () => new Promise(() => undefined),
      },
    );

    expect(report.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_800);
    expect(logger.error).toHaveBeenCalledWith('Telemetry flush did not finish in time');
  });

  it('keeps its limit timer referenced, so a flush without an open handle cannot end the process', async () => {
    const real = globalThis.setTimeout;
    const timers: NodeJS.Timeout[] = [];

    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = real(...args);

      timers.push(timer);

      return timer;
    }) as typeof setTimeout);

    let referencedDuringFlush: boolean | undefined;

    try {
      await shutdownGracefully(fakeApp([]), {
        logger: quiet,
        deadlineMs: 50,
        flush: async () => {
          // The deadline timer is long done; the newest timer is the flush limit.
          referencedDuringFlush = timers.at(-1)?.hasRef();
          await new Promise(() => undefined);
        },
      });
    } finally {
      spy.mockRestore();
    }

    expect(referencedDuringFlush).toBe(true);
  }, 5_000);

  it('exits non-zero through the helper, by the deadline', async () => {
    const target = new EventEmitter();
    const exit = vi.fn();
    const raise = vi.fn();

    installGracefulShutdown(fakeApp([], { close: () => new Promise(() => undefined) }), {
      target: target as never,
      raise,
      exit,
      logger: quiet,
      deadlineMs: 100,
      flush: () => new Promise(() => undefined),
    });

    target.emit('SIGTERM', 'SIGTERM');

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 1_800 });
    expect(raise).not.toHaveBeenCalled();
  });
});

describe('installGracefulShutdown', () => {
  it('re-raises the signal after a clean shutdown and ignores a second one', async () => {
    const steps: string[] = [];
    const target = new EventEmitter();
    const raise = vi.fn();
    const exit = vi.fn();

    installGracefulShutdown(fakeApp(steps), {
      target: target as never,
      raise,
      exit,
      logger: quiet,
    });

    target.emit('SIGTERM', 'SIGTERM');
    target.emit('SIGTERM', 'SIGTERM');

    await vi.waitFor(() => expect(raise).toHaveBeenCalledWith('SIGTERM'));
    expect(steps).toEqual(['drain', 'close']);
    expect(exit).not.toHaveBeenCalled();
    expect(target.listenerCount('SIGTERM')).toBe(0);
  });

  it('exits non-zero when the app fails to close', async () => {
    const target = new EventEmitter();
    const exit = vi.fn();

    const app = fakeApp([], {
      close: () => Promise.reject(new Error('db hook threw')),
    });

    installGracefulShutdown(app, { target: target as never, raise: vi.fn(), exit, logger: quiet });
    target.emit('SIGINT', 'SIGINT');

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });

  it('returns an uninstall function', () => {
    const target = new EventEmitter();

    const uninstall = installGracefulShutdown(fakeApp([]), {
      target: target as never,
      logger: quiet,
    });

    expect(target.listenerCount('SIGTERM')).toBe(1);
    uninstall();
    expect(target.listenerCount('SIGTERM')).toBe(0);
  });
});
