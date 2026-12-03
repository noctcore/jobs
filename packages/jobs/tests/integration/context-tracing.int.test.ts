import { AsyncLocalStorage } from 'node:async_hooks';

import type { INestApplicationContext } from '@nestjs/common';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  Worker,
  dedupe,
  defineQueue,
  queueToken,
  type JobContextHook,
  type JobOf,
  type JobQueue,
  type JobsTracing,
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
 * The context hook and tracing round trip through real Redis: `add()` stamps
 * the envelope into the job data, the worker strips it, re-enters the
 * producer's context and continues the trace. Unit tests use fakes for the
 * queue; this one reads the envelope back out of Redis.
 */

// The reserved envelope key is part of the persisted format, not of the public API.
type Jobs = { task: { n: number } };

const work = defineQueue<Jobs>('context-tracing', {
  attempts: 'once',
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 1,
});

const requestStore = new AsyncLocalStorage<Record<string, string>>();
const traceStore = new AsyncLocalStorage<string>();

let app: INestApplicationContext | undefined;
let prefix = '';

afterEach(async () => {
  await app?.close();
  app = undefined;
  await dropPrefix(redisUrl(), prefix);
});

describeRedis('context hook and tracing round trip on a real Redis', () => {
  it('stamps the envelope in add(), and the worker re-enters context.run and runInSpan', async () => {
    prefix = uniquePrefix();

    const seen: {
      data: unknown;
      jobContext: Readonly<Record<string, string>>;
      store: Record<string, string> | undefined;
      span: string | undefined;
    }[] = [];

    const spans: {
      name: string;
      attributes: Readonly<Record<string, string | number>>;
      carrier: Readonly<Record<string, string>>;
    }[] = [];

    const context: JobContextHook = {
      capture: () => requestStore.getStore(),
      run: (fields, fn) => requestStore.run({ ...fields }, fn),
    };

    const tracing: JobsTracing = {
      inject: (carrier) => {
        const trace = traceStore.getStore();

        if (trace !== undefined) carrier['traceparent'] = trace;
      },
      runInSpan: (name, attributes, carrier, fn) => {
        spans.push({ name, attributes, carrier });

        return traceStore.run(carrier['traceparent'] ?? 'no-trace', () =>
          fn({ setAttribute: () => undefined } as never),
        );
      },
    };

    @Worker(work)
    class TaskWorker extends JobHost<typeof work> {
      async handle(job: JobOf<Jobs>): Promise<void> {
        seen.push({
          data: job.data,
          jobContext: job.context,
          store: requestStore.getStore(),
          span: traceStore.getStore(),
        });
      }
    }

    // The producer app has no worker, so the job stays in Redis to be read raw.
    const producer = await bootApp({
      options: { redisUrl: redisUrl(), prefix, workers: false, context, telemetry: { tracing } },
      queues: [work],
    });

    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

    try {
      const queue = producer.get<JobQueue<Jobs>>(queueToken(work));

      const { id } = await requestStore.run({ requestId: 'req-1', tenant: 't-9' }, () =>
        traceStore.run(traceparent, () => queue.add('task', { n: 7 }, { dedupe: dedupe.none() })),
      );

      // What is in Redis: the payload plus one reserved envelope key.
      const stored = (await queue.bull.getJob(id))?.data as Record<string, unknown>;

      expect(stored['n']).toBe(7);

      expect(stored['_jobs']).toEqual({
        v: 1,
        ctx: { requestId: 'req-1', tenant: 't-9' },
        trace: { traceparent },
      });
    } finally {
      await producer.close();
    }

    // A worker app, with no ambient context of its own, picks the job up.
    app = await bootApp({
      options: { redisUrl: redisUrl(), prefix, context, telemetry: { tracing } },
      queues: [work],
      providers: [TaskWorker],
    });

    await waitFor(() => seen.length === 1);

    const [run] = seen;

    expect(run?.data).toEqual({ n: 7 });
    expect(run?.jobContext).toEqual({ requestId: 'req-1', tenant: 't-9' });
    expect(run?.store).toEqual({ requestId: 'req-1', tenant: 't-9' });
    expect(run?.span).toBe(traceparent);

    const [span] = spans;

    expect(span?.name).toBe('jobs.process context-tracing');
    expect(span?.carrier).toEqual({ traceparent });
    expect(span?.attributes['messaging.bullmq.job.name']).toBe('task');
    expect(span?.attributes['messaging.destination.name']).toBe('context-tracing');
  });

  it('runs a job added with no context and no trace with an empty context', async () => {
    prefix = uniquePrefix();

    const seen: { jobContext: Readonly<Record<string, string>>; store: unknown }[] = [];

    const context: JobContextHook = {
      capture: () => requestStore.getStore(),
      run: (fields, fn) => requestStore.run({ ...fields }, fn),
    };

    @Worker(work)
    class TaskWorker extends JobHost<typeof work> {
      async handle(job: JobOf<Jobs>): Promise<void> {
        seen.push({ jobContext: job.context, store: requestStore.getStore() });
      }
    }

    app = await bootApp({
      options: { redisUrl: redisUrl(), prefix, context },
      queues: [work],
      providers: [TaskWorker],
    });

    const queue = app.get<JobQueue<Jobs>>(queueToken(work));
    const { id } = await queue.add('task', { n: 1 }, { dedupe: dedupe.none() });

    await waitFor(() => seen.length === 1);
    expect(seen[0]).toEqual({ jobContext: {}, store: undefined });
    // No envelope was stamped at all.
    expect((await queue.bull.getJob(id))?.data).toEqual({ n: 1 });
  });
});
