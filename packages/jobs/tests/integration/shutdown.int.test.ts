import type { INestApplicationContext } from '@nestjs/common';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  JobsRuntime,
  Worker,
  dedupe,
  defineQueue,
  queueToken,
  shutdownGracefully,
  type JobOf,
  type JobQueue,
} from '../../src';
import type { JobsRuntimeImpl } from '../../src/jobs.runtime';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';
import { startProxy } from '../support/tcp-proxy';

type Jobs = { slow: { ms: number } };

const slow = defineQueue<Jobs>('slow', {
  attempts: 'once',
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

let app: INestApplicationContext | undefined;
let prefix = '';

afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = undefined;
  await dropPrefix(redisUrl(), prefix);
});

const quiet = { log: () => undefined, error: () => undefined };

// Added to every upper bound below: the bounds are timers (a grace, a QUIT),
// so a slow runner only needs room for scheduling and logging on top of them.
// They assert "never hangs until SIGKILL", not tight timing.
const SLACK_MS = 1_500;

async function boot(drainTimeoutMs: number): Promise<{
  queue: JobQueue<Jobs>;
  events: string[];
  runtime: JobsRuntimeImpl;
}> {
  prefix = uniquePrefix();

  const events: string[] = [];

  @Worker(slow)
  class SlowWorker extends JobHost<typeof slow> {
    async handle(job: JobOf<Jobs>): Promise<void> {
      events.push('started');
      await new Promise((resolve) => setTimeout(resolve, job.data.ms));
      events.push('finished');
    }
  }

  app = await bootApp({
    options: { redisUrl: redisUrl(), prefix, shutdown: { drainTimeoutMs } },
    queues: [slow],
    providers: [SlowWorker],
  });

  return {
    queue: app.get<JobQueue<Jobs>>(queueToken(slow)),
    events,
    runtime: app.get<JobsRuntimeImpl>(JobsRuntime),
  };
}

describeRedis('graceful shutdown on a real Redis', () => {
  it('lets the running job finish, then closes the app and the producer connection', async () => {
    const { queue, events, runtime } = await boot(10_000);
    const { id } = await queue.add('slow', { ms: 600 }, { dedupe: dedupe.none() });

    await waitFor(() => events.includes('started'));

    const steps: string[] = [];

    const report = await shutdownGracefully(app as INestApplicationContext, {
      logger: quiet,
      flush: async () => {
        steps.push(`flush after ${events.join(',')}`);
      },
    });

    app = undefined;

    expect(report).toEqual({
      drain: { drained: ['slow'], abandoned: [] },
      closed: true,
      timedOut: false,
    });

    expect(events).toEqual(['started', 'finished']);
    expect(steps).toEqual(['flush after started,finished']);
    // QUIT was acknowledged; the socket then closes on its own.
    await waitFor(() => runtime.producerConnection.status === 'end', 2_000);

    // The job completed in Redis; it did not come back as stalled.
    const probe = await bootApp({
      options: { redisUrl: redisUrl(), prefix, workers: false },
      queues: [slow],
    });

    try {
      const job = await probe.get<JobQueue<Jobs>>(queueToken(slow)).bull.getJob(id);

      expect(await job?.getState()).toBe('completed');
    } finally {
      await probe.close();
    }
  });

  it('aborts a job that outlives the drain timeout and hands it back instead of hanging the stop', async () => {
    const { queue, events } = await boot(200);
    const { id } = await queue.add('slow', { ms: 5_000 }, { dedupe: dedupe.none() });

    await waitFor(() => events.includes('started'));

    const started = Date.now();
    const report = await shutdownGracefully(app as INestApplicationContext, { logger: quiet });

    app = undefined;

    expect(report.drain).toEqual({ drained: [], abandoned: ['slow'] });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(events).toEqual(['started']);

    // The handler ignored its signal, yet the job is back in the queue
    // without a spent attempt instead of waiting to be found stalled.
    const probe = await bootApp({
      options: { redisUrl: redisUrl(), prefix, workers: false },
      queues: [slow],
    });

    try {
      const job = await probe.get<JobQueue<Jobs>>(queueToken(slow)).bull.getJob(id);

      expect(['delayed', 'waiting']).toContain(await job?.getState());
      expect(job?.attemptsMade).toBe(0);
    } finally {
      await probe.close();
    }
  });

  it('leaves by the deadline when Redis stops answering, a job runs on and the flush hangs', async () => {
    prefix = uniquePrefix();

    const proxy = await startProxy(new URL(redisUrl()));
    const events: string[] = [];

    @Worker(slow)
    class Stuck extends JobHost<typeof slow> {
      async handle(): Promise<void> {
        events.push('started');
        await new Promise(() => undefined);
      }
    }

    app = await bootApp({
      options: { redisUrl: proxy.url, prefix, shutdown: { drainTimeoutMs: 300 } },
      queues: [slow],
      providers: [Stuck],
    });

    await app
      .get<JobQueue<Jobs>>(queueToken(slow))
      .add('slow', { ms: 0 }, { dedupe: dedupe.none() });

    await waitFor(() => events.includes('started'));

    // Redis is still there but answers nothing, so no hand-back, no QUIT and
    // no queue close can complete.
    proxy.freeze();

    const started = Date.now();

    const report = await shutdownGracefully(app, {
      logger: quiet,
      deadlineMs: 4_000,
      flush: () => new Promise(() => undefined),
    });

    app = undefined;

    const elapsed = Date.now() - started;

    // The deadline, plus at most the flush grace; never the platform's SIGKILL.
    expect(elapsed).toBeLessThan(4_000 + 1_000 + SLACK_MS);
    expect(report.closed).toBe(false);
    expect(report.drain?.abandoned).toEqual(['slow']);

    await proxy.cut();
  });

  it('finishes drain and close inside their documented bounds when Redis stops answering', async () => {
    prefix = uniquePrefix();

    const proxy = await startProxy(new URL(redisUrl()));
    const events: string[] = [];

    @Worker(slow)
    class Stuck extends JobHost<typeof slow> {
      async handle(): Promise<void> {
        events.push('started');
        await new Promise(() => undefined);
      }
    }

    app = await bootApp({
      options: { redisUrl: proxy.url, prefix, shutdown: { drainTimeoutMs: 300 } },
      queues: [slow],
      providers: [Stuck],
    });

    await app
      .get<JobQueue<Jobs>>(queueToken(slow))
      .add('slow', { ms: 0 }, { dedupe: dedupe.none() });

    await waitFor(() => events.includes('started'));
    proxy.freeze();

    const runtime = app.get(JobsRuntime);
    const drainStarted = Date.now();

    await runtime.drain(300);

    // The drain timeout, then the 2 s hand-back grace; the forced worker close
    // adds nothing even though Redis never answers.
    expect(Date.now() - drainStarted).toBeLessThan(300 + 2_000 + SLACK_MS);

    const closeStarted = Date.now();

    await app.close();
    app = undefined;

    // The queue close and the producer QUIT are each cut off at 2 s.
    expect(Date.now() - closeStarted).toBeLessThan(2_000 + 2_000 + SLACK_MS);

    await proxy.cut();
  });
});
