import type { INestApplicationContext } from '@nestjs/common';
import { Worker as BullWorker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  Worker,
  dedupe,
  defineQueue,
  expo,
  queueToken,
  type FailureContext,
  type FailureReason,
  type JobOf,
  type JobQueue,
  type JobsMetrics,
} from '../../src';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';

/**
 * A job whose worker died (or lost its lock) mid-run is "stalled": BullMQ's
 * stalled check moves it back to wait, and past `maxStalledCount` (1 by
 * default) it marks the job with a deferred failure, so the next worker that
 * fetches it fails it at once without calling `handle()`. Without a `failed`
 * listener that job reaches the failed set uncounted, unreported and without
 * `onFinalFailure`.
 *
 * A real crash is slow to reproduce (the stalled check runs every 30 s), so
 * the test builds the state a crash leaves: a job taken by a worker that is
 * gone (in the active list, its lock expired) and already marked by a first
 * pass of the stalled check. The app's worker runs its own check at boot and
 * finds it.
 */

type Jobs = { task: { n: number } };

const work = defineQueue<Jobs>('stall-work', {
  attempts: 3,
  backoff: expo('50ms'),
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

let app: INestApplicationContext | undefined;
let producer: INestApplicationContext | undefined;
let prefix = '';

afterEach(async () => {
  await app?.close();
  await producer?.close();
  app = undefined;
  producer = undefined;
  await dropPrefix(redisUrl(), prefix);
});

interface Recorder {
  readonly handled: number[];
  readonly finals: { name: string; error: string }[];
  readonly reports: FailureContext[];
  readonly failures: { job: string; final: boolean; reason: FailureReason }[];
  readonly stalls: { queue: string; job: string }[];
}

/** Puts one job in the state a crashed worker leaves it in, stalled `times` times before. */
async function crashMidRun(queue: JobQueue<Jobs>, stalledBefore: number): Promise<string> {
  const { id } = await queue.add('task', { n: 1 }, { dedupe: dedupe.none() });
  const url = redisUrl();

  // A worker that takes the job and is never heard from again.
  const ghost = new BullWorker(work.name, null, { connection: { url } as never, prefix });

  await ghost.getNextJob('ghost-token');
  await ghost.close(true);

  const redis = new Redis(url);
  const base = `${prefix}:${work.name}`;

  try {
    await redis.del(`${base}:${id}:lock`, `${base}:stalled-check`);

    if (stalledBefore > 0) await redis.hset(`${base}:${id}`, 'stc', stalledBefore);

    // The first pass of the stalled check, which marks every active job.
    await redis.sadd(`${base}:stalled`, id);
  } finally {
    redis.disconnect();
  }

  return id;
}

async function boot(settings: { throwOnStall?: boolean } = {}): Promise<{
  queue: JobQueue<Jobs>;
  rec: Recorder;
  start: () => Promise<void>;
}> {
  prefix = uniquePrefix();

  const rec: Recorder = { handled: [], finals: [], reports: [], failures: [], stalls: [] };

  @Worker(work)
  class StallWorker extends JobHost<typeof work> {
    async handle(job: JobOf<Jobs>): Promise<void> {
      rec.handled.push(job.attempt);
    }

    override onFinalFailure(job: JobOf<Jobs>, error: unknown): void {
      rec.finals.push({ name: job.name, error: error instanceof Error ? error.message : '' });
    }
  }

  const metrics: JobsMetrics = {
    jobFailed: ({ job, final, reason }) => rec.failures.push({ job, final, reason }),
    jobStalled: (labels) => {
      rec.stalls.push(labels);

      if (settings.throwOnStall === true) throw new Error('metrics backend down');
    },
  };

  const options = {
    redisUrl: redisUrl(),
    prefix,
    telemetry: {
      metrics,
      errors: { report: (_error: unknown, context: FailureContext) => rec.reports.push(context) },
    },
  };

  // A producer-only app sets the stage; the worker app starts after it.
  producer = await bootApp({ options: { ...options, workers: false }, queues: [work] });

  const queue = producer.get<JobQueue<Jobs>>(queueToken(work));

  const start = async (): Promise<void> => {
    app = await bootApp({ options, queues: [work], providers: [StallWorker] });
  };

  return { queue, rec, start };
}

describeRedis('stalled jobs on a real Redis', () => {
  it('counts and logs a stall BullMQ retries, and the job then runs normally', async () => {
    const { queue, rec, start } = await boot();
    const id = await crashMidRun(queue, 0);

    await start();
    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'completed');

    expect(rec.stalls).toEqual([{ queue: work.name, job: 'task' }]);
    expect(rec.handled).toEqual([1]);
    expect(rec.failures).toEqual([]);
    expect(rec.reports).toEqual([]);
    expect(rec.finals).toEqual([]);
  });

  it('reports a job that stalled past the limit as a final failure, exactly once', async () => {
    const { queue, rec, start } = await boot();
    const id = await crashMidRun(queue, 1);

    await start();
    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'failed');
    await waitFor(() => rec.finals.length > 0, 2_000);
    // Room for a duplicate report to show up.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(rec.handled).toEqual([]);
    expect(rec.failures).toEqual([{ job: 'task', final: true, reason: 'stalled' }]);
    expect(rec.finals).toEqual([{ name: 'task', error: 'job stalled more than allowable limit' }]);

    expect(rec.reports).toEqual([
      expect.objectContaining({ kind: 'job', queue: work.name, job: 'task', jobId: id }),
    ]);
  });

  it('never lets a throwing jobStalled metric escape as an unhandled rejection', async () => {
    const { queue, rec, start } = await boot({ throwOnStall: true });
    const id = await crashMidRun(queue, 0);

    await start();
    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'completed');

    expect(rec.handled).toEqual([1]);
  });
});

/**
 * A real lost lock: the handler's own lock disappears mid-run (what an event
 * loop blocked past lockDuration, or a Redis failover, does), and the attempt
 * then throws on what is its last attempt. BullMQ cannot move the job to
 * failed ("Missing lock"), so nothing may be reported yet: the stalled check
 * puts the job back, and the run that follows decides.
 */
const single = defineQueue<Jobs>('lost-lock', {
  attempts: 'once',
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

describeRedis('a lost lock on a real Redis', () => {
  async function bootLost(second: 'succeed' | 'fail'): Promise<{
    queue: JobQueue<Jobs>;
    rec: Recorder;
    secondApp: () => Promise<void>;
  }> {
    prefix = uniquePrefix();

    const rec: Recorder = { handled: [], finals: [], reports: [], failures: [], stalls: [] };
    const url = redisUrl();

    @Worker(single)
    class LosesLock extends JobHost<typeof single> {
      async handle(job: JobOf<Jobs>): Promise<void> {
        rec.handled.push(job.attempt);

        if (rec.handled.length === 1) {
          const redis = new Redis(url);

          try {
            await redis.del(`${prefix}:${single.name}:${job.id}:lock`);
          } finally {
            redis.disconnect();
          }

          throw new Error('failed after the lock was lost');
        }

        if (second === 'fail') throw new Error('failed again');
      }

      override onFinalFailure(job: JobOf<Jobs>, error: unknown): void {
        rec.finals.push({ name: job.name, error: error instanceof Error ? error.message : '' });
      }
    }

    const options = {
      redisUrl: url,
      prefix,
      telemetry: {
        metrics: {
          jobFailed: ({
            job,
            final,
            reason,
          }: {
            job: string;
            final: boolean;
            reason: FailureReason;
          }) => rec.failures.push({ job, final, reason }),
        },
        errors: { report: (_error: unknown, context: FailureContext) => rec.reports.push(context) },
      },
    };

    app = await bootApp({ options, queues: [single], providers: [LosesLock] });

    const queue = app.get<JobQueue<Jobs>>(queueToken(single));

    const secondApp = async (): Promise<void> => {
      producer = await bootApp({ options, queues: [single], providers: [LosesLock] });
    };

    return { queue, rec, secondApp };
  }

  /** What the stalled check's first pass would have done; the next worker's boot check moves it. */
  async function markStalled(id: string): Promise<void> {
    const redis = new Redis(redisUrl());
    const base = `${prefix}:${single.name}`;

    try {
      await redis.del(`${base}:stalled-check`);
      await redis.sadd(`${base}:stalled`, id);
    } finally {
      redis.disconnect();
    }
  }

  it('reports nothing when the job then succeeds on the run after the stall', async () => {
    const { queue, rec, secondApp } = await bootLost('succeed');
    const { id } = await queue.add('task', { n: 1 }, { dedupe: dedupe.none() });

    await waitFor(() => rec.handled.length === 1);
    // Room for a premature report to show up.
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(rec.finals).toEqual([]);
    expect(rec.reports).toEqual([]);
    expect(rec.failures).toEqual([]);
    expect(await (await queue.bull.getJob(id))?.getState()).toBe('active');

    await markStalled(id);
    await secondApp();
    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'completed');

    expect(rec.handled).toEqual([1, 1]);
    expect(rec.finals).toEqual([]);
    expect(rec.reports).toEqual([]);
    expect(rec.failures).toEqual([]);
  });

  it('reports the job exactly once when the run after the stall fails for good', async () => {
    const { queue, rec, secondApp } = await bootLost('fail');
    const { id } = await queue.add('task', { n: 1 }, { dedupe: dedupe.none() });

    await waitFor(() => rec.handled.length === 1);
    await markStalled(id);
    await secondApp();
    await waitFor(async () => (await (await queue.bull.getJob(id))?.getState()) === 'failed');
    await waitFor(() => rec.finals.length > 0, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(rec.finals).toEqual([{ name: 'task', error: 'failed again' }]);
    expect(rec.reports).toHaveLength(1);
    expect(rec.failures).toEqual([{ job: 'task', final: true, reason: 'error' }]);
  });
});
