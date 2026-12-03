import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  JobsRuntime,
  JobShutdownError,
  JobTimeoutError,
  Sweep,
  Worker,
  dedupe,
  defineQueue,
  expo,
  queueToken,
  shutdownGracefully,
  type FailureContext,
  type FailureReason,
  type JobOf,
  type JobQueue,
  type JobsMetrics,
  type SweepContext,
} from '../../src';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';
import { startProxy } from '../support/tcp-proxy';

/**
 * No handler or sweep may hold a worker slot forever: a hung attempt fails at
 * its timeout and is retried, a hung sweep does not stop the other sweeps,
 * and at the drain timeout running jobs are aborted and handed back.
 */

type Jobs = { hang: { until: number } };

const retrying = defineQueue<Jobs>('bounded-retry', {
  attempts: 2,
  backoff: expo('50ms'),
  timeout: '300ms',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

const draining = defineQueue<Jobs>('bounded-drain', {
  attempts: 3,
  backoff: expo('50ms'),
  timeout: '1m',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

const apps: INestApplicationContext[] = [];
let prefix = '';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
  await dropPrefix(redisUrl(), prefix);
});

/** Never settles, and ignores its signal: the worst handler there is. */
const hangForever = (): Promise<never> => new Promise<never>(() => undefined);

interface Recorder {
  readonly runs: { name: string; attempt: number; signal: AbortSignal }[];
  readonly failures: { job: string; final: boolean; reason: FailureReason }[];
  readonly finals: unknown[];
  readonly reports: FailureContext[];
}

function recorder(): Recorder {
  return { runs: [], failures: [], finals: [], reports: [] };
}

function telemetry(rec: Recorder): { metrics: JobsMetrics; errors: { report: () => void } } {
  return {
    metrics: { jobFailed: ({ job, final, reason }) => rec.failures.push({ job, final, reason }) },
    errors: { report: (...args: unknown[]) => void rec.reports.push(args[1] as FailureContext) },
  };
}

describeRedis('bounded execution on a real Redis', () => {
  it('fails a hung attempt at its timeout, frees the slot and retries it', async () => {
    prefix = uniquePrefix();

    const rec = recorder();

    @Worker(retrying)
    class HangOnce extends JobHost<typeof retrying> {
      async handle(job: JobOf<Jobs>): Promise<string> {
        rec.runs.push({ name: job.name, attempt: job.attempt, signal: job.signal });

        if (job.attempt === 1) return hangForever();

        return 'done';
      }

      override onFinalFailure(_job: JobOf<Jobs>, error: unknown): void {
        rec.finals.push(error);
      }
    }

    const app = await bootApp({
      options: { redisUrl: redisUrl(), prefix, telemetry: telemetry(rec) },
      queues: [retrying],
      providers: [HangOnce],
    });

    apps.push(app);

    const queue = app.get<JobQueue<Jobs>>(queueToken(retrying));
    const { id } = await queue.add('hang', { until: 0 }, { dedupe: dedupe.none() });

    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'completed');

    // Concurrency 1: the retry could only run because the hung attempt let go of the slot.
    expect(rec.runs.map((run) => run.attempt)).toEqual([1, 2]);
    expect(rec.runs[0]?.signal.aborted).toBe(true);
    expect(rec.runs[0]?.signal.reason).toBeInstanceOf(JobTimeoutError);
    expect(rec.failures).toEqual([{ job: 'hang', final: false, reason: 'timeout' }]);
    expect(rec.finals).toEqual([]);
    expect(rec.reports).toEqual([]);
  });

  it('fails a job for good when its last attempt times out, with the timeout as the reason', async () => {
    prefix = uniquePrefix();

    const rec = recorder();

    @Worker(retrying)
    class AlwaysHang extends JobHost<typeof retrying> {
      handle(): Promise<never> {
        return hangForever();
      }

      override onFinalFailure(_job: JobOf<Jobs>, error: unknown): void {
        rec.finals.push(error);
      }
    }

    const app = await bootApp({
      options: { redisUrl: redisUrl(), prefix, telemetry: telemetry(rec) },
      queues: [retrying],
      providers: [AlwaysHang],
    });

    apps.push(app);

    const queue = app.get<JobQueue<Jobs>>(queueToken(retrying));
    const { id } = await queue.add('hang', { until: 0 }, { dedupe: dedupe.none() });

    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'failed');
    await waitFor(() => rec.finals.length === 1, 2_000);

    expect((await queue.bull.getJob(id))?.failedReason).toBe(
      'queue "bounded-retry" job "hang" ran past its 300 ms timeout.',
    );

    expect(rec.failures).toEqual([
      { job: 'hang', final: false, reason: 'timeout' },
      { job: 'hang', final: true, reason: 'timeout' },
    ]);

    expect(rec.finals[0]).toBeInstanceOf(JobTimeoutError);
    expect(rec.reports).toEqual([expect.objectContaining({ kind: 'job', attempt: 2 })]);
  });

  it('keeps every other sweep running while one sweep hangs, and times the hung one out', async () => {
    prefix = uniquePrefix();

    const events: string[] = [];
    const signals: AbortSignal[] = [];

    @Injectable()
    class Sweeps {
      @Sweep('stuck', { every: '200ms' }, { timeout: '1200ms' })
      stuck(ctx: SweepContext): Promise<never> {
        events.push('stuck:start');
        signals.push(ctx.signal);

        return hangForever();
      }

      @Sweep('beat', { every: '200ms' })
      async beat(): Promise<void> {
        events.push('beat');
      }
    }

    const metrics: JobsMetrics = {
      sweepFailed: (sweep, reason) => events.push(`failed:${sweep}:${reason}`),
    };

    apps.push(
      await bootApp({
        options: { redisUrl: redisUrl(), prefix, telemetry: { metrics } },
        providers: [Sweeps],
      }),
    );

    await waitFor(() => events.includes('failed:stuck:timeout'), 10_000);

    const beforeTimeout = events.slice(0, events.indexOf('failed:stuck:timeout'));

    // The hung sweep held one slot; the other sweep kept ticking beside it.
    expect(beforeTimeout.filter((e) => e === 'beat').length).toBeGreaterThanOrEqual(3);
    // Ticks of the hung sweep that came due meanwhile were skipped, not stacked.
    expect(beforeTimeout.filter((e) => e === 'stuck:start')).toHaveLength(1);
    expect(signals[0]?.reason).toBeInstanceOf(JobTimeoutError);
  });

  it('aborts a running job at the drain timeout and hands it back without spending an attempt', async () => {
    prefix = uniquePrefix();

    const rec = recorder();

    @Worker(draining)
    class Cooperative extends JobHost<typeof draining> {
      async handle(job: JobOf<Jobs>): Promise<string> {
        rec.runs.push({ name: job.name, attempt: job.attempt, signal: job.signal });

        if (job.data.until > Date.now()) {
          // Waits like a well-behaved call: until the work is done or the signal aborts.
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, job.data.until - Date.now());

            job.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(job.signal.reason as Error);
            });
          });
        }

        return 'done';
      }
    }

    const options = { redisUrl: redisUrl(), prefix, telemetry: telemetry(rec) };

    const first = await bootApp({
      options: { ...options, shutdown: { drainTimeoutMs: 300 } },
      queues: [draining],
      providers: [Cooperative],
    });

    const queue = first.get<JobQueue<Jobs>>(queueToken(draining));

    const { id } = await queue.add(
      'hang',
      { until: Date.now() + 60_000 },
      { dedupe: dedupe.none() },
    );

    await waitFor(() => rec.runs.length === 1);

    const started = Date.now();
    const quiet = { log: () => undefined, error: () => undefined };
    const report = await shutdownGracefully(first, { logger: quiet });

    expect(report.drain).toEqual({ drained: [], abandoned: ['bounded-drain'] });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(rec.runs[0]?.signal.reason).toBeInstanceOf(JobShutdownError);
    expect(rec.failures).toEqual([]);

    // Back in the queue, its attempts untouched.
    const second = await bootApp({
      options: { ...options, workers: false },
      queues: [draining],
    });

    apps.push(second);

    const inspect = second.get<JobQueue<Jobs>>(queueToken(draining)).bull;
    const job = await inspect.getJob(id);

    expect(['delayed', 'waiting']).toContain(await job?.getState());
    expect(job?.attemptsMade).toBe(0);

    // The next worker runs it as its first attempt again (quickly, this time).
    await job?.updateData({ until: 0 });
    apps.push(await bootApp({ options, queues: [draining], providers: [Cooperative] }));

    await waitFor(async () => (await (await inspect.getJob(id))?.getState()) === 'completed');
    expect(rec.runs.map((run) => run.attempt)).toEqual([1, 1]);
    expect(rec.failures).toEqual([]);
  });

  it('still finishes the drain in its bound when Redis stops answering mid-job', async () => {
    prefix = uniquePrefix();

    const rec = recorder();
    const proxy = await startProxy(new URL(redisUrl()));

    @Worker(draining)
    class Cooperative extends JobHost<typeof draining> {
      async handle(job: JobOf<Jobs>): Promise<void> {
        rec.runs.push({ name: job.name, attempt: job.attempt, signal: job.signal });

        await new Promise((_resolve, reject) => {
          job.signal.addEventListener('abort', () => reject(job.signal.reason as Error));
        });
      }
    }

    const app = await bootApp({
      options: { redisUrl: proxy.url, prefix, telemetry: telemetry(rec) },
      queues: [draining],
      providers: [Cooperative],
    });

    const queue = app.get<JobQueue<Jobs>>(queueToken(draining));

    await queue.add('hang', { until: 0 }, { dedupe: dedupe.none() });
    await waitFor(() => rec.runs.length === 1);

    // Redis is still there but answers nothing: the hand-back cannot reach it.
    proxy.freeze();

    const started = Date.now();
    const result = await app.get(JobsRuntime).drain(300);

    // 300 ms drain, then at most the 2 s hand-back grace, then a forced close.
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(result).toEqual({ drained: [], abandoned: ['bounded-drain'] });

    await proxy.cut();
    await app.close().catch(() => undefined);
  });

  it('adds no extra tick when a sweep tick handed back at shutdown runs again', async () => {
    prefix = uniquePrefix();

    const runs: string[] = [];

    @Injectable()
    class Sweeps {
      @Sweep('hourly', { every: '1h' })
      async hourly(ctx: SweepContext): Promise<void> {
        runs.push(ctx.jobId);

        // The first run hangs until shutdown aborts it; a later run finishes.
        if (runs.length === 1) {
          await new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error));
          });
        }
      }
    }

    const first = await bootApp({
      options: { redisUrl: redisUrl(), prefix, shutdown: { drainTimeoutMs: 200 } },
      providers: [Sweeps],
    });

    await waitFor(() => runs.length === 1);

    const quiet = { log: () => undefined, error: () => undefined };

    await shutdownGracefully(first, { logger: quiet });

    const inspect = new Queue('jobs-sweeps', { connection: urlConnection(), prefix });

    try {
      const handedBack = await inspect.getJob(runs[0] ?? '');

      expect(['delayed', 'waiting']).toContain(await handedBack?.getState());

      apps.push(await bootApp({ options: { redisUrl: redisUrl(), prefix }, providers: [Sweeps] }));
      await waitFor(() => runs.length === 2);
      await waitFor(async () => (await inspect.getJob(runs[0] ?? ''))?.finishedOn !== undefined);

      // The same tick ran again, and only the next hour's tick is queued.
      expect(runs[1]).toBe(runs[0]);

      const queued = await inspect.getJobs(['delayed', 'waiting', 'active']);

      expect(queued).toHaveLength(1);
      expect(queued[0]?.id).not.toBe(runs[0]);
    } finally {
      await inspect.close();
    }
  });
});

function urlConnection(): { host: string; port: number } {
  const url = new URL(redisUrl());

  return { host: url.hostname, port: Number(url.port) };
}
