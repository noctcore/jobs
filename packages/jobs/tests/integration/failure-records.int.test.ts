import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { Redis } from 'ioredis';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  JobsRuntime,
  Sweep,
  Worker,
  dedupe,
  defineQueue,
  queueToken,
  type FailureContext,
  type JobQueue,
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

/**
 * Failures are recorded from the worker's `failed` event, after BullMQ stored
 * them. Two things follow: the drain waits for a record still in flight (or
 * the process exits with its error report and `onFinalFailure` unfinished),
 * and a sweep tick's failure is recorded there too, exactly once, never from
 * inside the tick.
 */

type Jobs = { task: { n: number } };

const once = defineQueue<Jobs>('records-once', {
  attempts: 'once',
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

const apps: INestApplicationContext[] = [];
let prefix = '';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
  await dropPrefix(redisUrl(), prefix);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describeRedis('failure records on a real Redis', () => {
  it('waits for a final failure in the drain window to be reported before drain resolves', async () => {
    prefix = uniquePrefix();

    const events: string[] = [];
    let release: (() => void) | undefined;

    @Worker(once)
    class FailsLate extends JobHost<typeof once> {
      async handle(): Promise<void> {
        events.push('handle:start');

        await new Promise<void>((resolve) => {
          release = resolve;
        });

        throw new Error('relay down');
      }

      override async onFinalFailure(): Promise<void> {
        events.push('hook:start');
        await sleep(300);
        events.push('hook:end');
      }
    }

    const errors = {
      report: async (): Promise<void> => {
        events.push('report:start');
        await sleep(200);
        events.push('report:end');
      },
    };

    const app = await bootApp({
      options: { redisUrl: redisUrl(), prefix, telemetry: { errors } as never },
      queues: [once],
      providers: [FailsLate],
    });

    apps.push(app);

    await app
      .get<JobQueue<Jobs>>(queueToken(once))
      .add('task', { n: 1 }, { dedupe: dedupe.none() });

    await waitFor(() => release !== undefined);

    const drained = app.get(JobsRuntime).drain(5_000);

    // The job fails inside the drain window, after the worker stopped fetching.
    release?.();

    const result = await drained;

    events.push('drain:resolved');

    expect(result).toEqual({ drained: ['records-once'], abandoned: [] });

    expect(events).toEqual([
      'handle:start',
      'report:start',
      'report:end',
      'hook:start',
      'hook:end',
      'drain:resolved',
    ]);
  });

  it('records a sweep tick that failed after losing its lock exactly once', async () => {
    prefix = uniquePrefix();

    const url = redisUrl();
    const ticks: string[] = [];
    const failed: string[] = [];
    const onError: string[] = [];
    const reports: FailureContext[] = [];

    @Injectable()
    class Sweeps {
      @Sweep('nightly', { every: '1h' })
      async nightly(ctx: SweepContext): Promise<void> {
        ticks.push(ctx.jobId);

        if (ticks.length === 1) {
          // The lock expired under the tick: BullMQ refuses to store this
          // failure and the stalled check runs the tick again.
          const redis = new Redis(url);

          try {
            await redis.del(`${prefix}:jobs-sweeps:${ctx.jobId}:lock`);
          } finally {
            redis.disconnect();
          }
        }

        throw new Error(`tick ${ticks.length} failed`);
      }
    }

    const options = {
      redisUrl: url,
      prefix,
      telemetry: {
        metrics: {
          sweepFailed: (sweep: string, reason: string) => failed.push(`${sweep}:${reason}`),
        },
        errors: { report: (_error: unknown, context: FailureContext) => reports.push(context) },
      },
      sweeps: { onError: (sweep: string) => void onError.push(sweep) },
    };

    apps.push(await bootApp({ options, providers: [Sweeps] }));
    await waitFor(() => ticks.length === 1);
    // Room for a premature record to show up.
    await sleep(300);

    expect(failed).toEqual([]);
    expect(reports).toEqual([]);
    expect(onError).toEqual([]);

    // What the stalled check's first pass would have done; the next worker's boot check moves it.
    const redis = new Redis(url);

    try {
      await redis.del(`${prefix}:jobs-sweeps:stalled-check`);
      await redis.sadd(`${prefix}:jobs-sweeps:stalled`, ticks[0] ?? '');
    } finally {
      redis.disconnect();
    }

    apps.push(await bootApp({ options, providers: [Sweeps] }));
    await waitFor(() => failed.length > 0);
    await sleep(300);

    expect(ticks).toEqual([ticks[0], ticks[0]]);
    expect(failed).toEqual(['nightly:error']);
    expect(onError).toEqual(['nightly']);

    expect(reports).toEqual([
      expect.objectContaining({ kind: 'sweep', sweep: 'nightly', jobId: ticks[0] }),
    ]);
  });
});
