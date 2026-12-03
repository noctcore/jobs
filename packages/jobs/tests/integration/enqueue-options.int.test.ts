import type { INestApplicationContext } from '@nestjs/common';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  Worker,
  dedupe,
  defineQueue,
  queueToken,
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

/**
 * Enqueue options on a real queue: debounce, delay, priority, and
 * `releaseDedupe` after a failed job. Unit tests only map the options.
 */

type Jobs = { task: { label: string } };

const keep = { completed: '1h', failed: '7d' } as const;

const tasks = defineQueue<Jobs>('enqueue-options', {
  attempts: 'once',
  timeout: '30s',
  keep,
  concurrency: 1,
});

let app: INestApplicationContext | undefined;
let prefix = '';

afterEach(async () => {
  await app?.close();
  app = undefined;
  await dropPrefix(redisUrl(), prefix);
});

interface Handled {
  readonly label: string;
  readonly at: number;
}

async function boot(options: {
  workers: boolean;
  failLabels?: readonly string[];
}): Promise<{ queue: JobQueue<Jobs>; handled: Handled[] }> {
  prefix = uniquePrefix();

  const handled: Handled[] = [];

  @Worker(tasks)
  class TaskWorker extends JobHost<typeof tasks> {
    async handle(job: JobOf<Jobs>): Promise<void> {
      handled.push({ label: job.data.label, at: Date.now() });

      if (options.failLabels?.includes(job.data.label) === true) throw new Error('boom');
    }
  }

  app = await bootApp({
    options: { redisUrl: redisUrl(), prefix, workers: options.workers },
    queues: [tasks],
    providers: [TaskWorker],
  });

  return { queue: app.get<JobQueue<Jobs>>(queueToken(tasks)), handled };
}

describeRedis('enqueue options on a real queue', () => {
  it('debounce: only the last payload runs, once, after the quiet period', async () => {
    const { queue, handled } = await boot({ workers: true });
    const key = ['digest', 'user-1'];
    let lastAddAt = 0;

    const ids: string[] = [];

    for (const label of ['first', 'second', 'third']) {
      lastAddAt = Date.now();
      ids.push((await queue.add('task', { label }, { dedupe: dedupe.debounce(key, '700ms') })).id);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    // Each call replaces the waiting job, so only the last id is still in Redis.
    expect(await queue.bull.getJob(ids[0] ?? '')).toBeUndefined();
    expect(await queue.bull.getJob(ids[1] ?? '')).toBeUndefined();
    expect(await (await queue.bull.getJob(ids[2] ?? ''))?.getState()).toBe('delayed');
    expect(await queue.bull.getDelayedCount()).toBe(1);

    await waitFor(() => handled.length >= 1, 10_000);
    // Give a wrongly separate job time to show up before asserting there is none.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(handled.map((h) => h.label)).toEqual(['third']);
    // The wait restarted with each call: not before the 700 ms wait after the last add.
    expect((handled[0]?.at ?? 0) - lastAddAt).toBeGreaterThanOrEqual(650);
  });

  it('delay: the job waits in the delayed set and runs no earlier than the delay', async () => {
    const { queue, handled } = await boot({ workers: true });
    const added = Date.now();

    const { id } = await queue.add(
      'task',
      { label: 'later' },
      { dedupe: dedupe.none(), delay: '600ms' },
    );

    expect(await (await queue.bull.getJob(id))?.getState()).toBe('delayed');
    expect(handled).toEqual([]);

    await waitFor(() => handled.length === 1, 10_000);
    expect((handled[0]?.at ?? 0) - added).toBeGreaterThanOrEqual(550);
  });

  it('priority: a lower number runs first among prioritised jobs, and unprioritised ones go before them', async () => {
    // No worker while enqueueing, so the order is decided by Redis alone.
    const { queue } = await boot({ workers: false });

    await queue.add('task', { label: 'plain' }, { dedupe: dedupe.none() });
    await queue.add('task', { label: 'p5' }, { dedupe: dedupe.none(), priority: 5 });
    await queue.add('task', { label: 'p1' }, { dedupe: dedupe.none(), priority: 1 });

    await app?.close();

    const handled: string[] = [];

    @Worker(tasks)
    class TaskWorker extends JobHost<typeof tasks> {
      async handle(job: JobOf<Jobs>): Promise<void> {
        handled.push(job.data.label);
      }
    }

    app = await bootApp({
      options: { redisUrl: redisUrl(), prefix },
      queues: [tasks],
      providers: [TaskWorker],
    });

    await waitFor(() => handled.length === 3, 10_000);
    // BullMQ serves unprioritised jobs first (the AddOptions doc says prioritised jobs wait behind them).
    expect(handled).toEqual(['plain', 'p1', 'p5']);
  });

  it('releaseDedupe after a failure: a window keeps holding the failed job until released', async () => {
    const { queue, handled } = await boot({ workers: true, failLabels: ['bad'] });
    const key = ['announce', '42'];

    const first = await queue.add('task', { label: 'bad' }, { dedupe: dedupe.window(key, '1h') });

    await waitFor(() => handled.length === 1);

    await waitFor(
      async () =>
        (await queue.bull.getJob(first.id))?.getState().then((s) => s === 'failed') ?? false,
    );

    // The failed job still holds the window: the retry is dropped onto it.
    const dropped = await queue.add(
      'task',
      { label: 'again' },
      { dedupe: dedupe.window(key, '1h') },
    );

    expect(dropped.id).toBe(first.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(handled.map((h) => h.label)).toEqual(['bad']);

    // Releasing it on purpose lets the next add through as a new job.
    expect(await queue.releaseDedupe(key)).toBe(true);

    const second = await queue.add(
      'task',
      { label: 'again' },
      { dedupe: dedupe.window(key, '1h') },
    );

    expect(second.id).not.toBe(first.id);
    await waitFor(() => handled.length === 2);
    expect(handled.map((h) => h.label)).toEqual(['bad', 'again']);
    // Releasing a window that is not open says so.
    expect(await queue.releaseDedupe(['never', 'used'])).toBe(false);
  });
});
