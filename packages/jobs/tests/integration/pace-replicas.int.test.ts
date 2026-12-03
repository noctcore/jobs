import type { INestApplicationContext } from '@nestjs/common';
import { afterEach, expect, it } from 'vitest';

import {
  JobHost,
  Worker,
  dedupe,
  defineQueue,
  expo,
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
 * The docs promise `pace` holds across every replica: the limiter lives in
 * Redis, not in the process. Two apps work one queue paced at 3 per second.
 */

type Jobs = { call: { n: number } };

const provider = defineQueue<Jobs>('pace-replicas', {
  attempts: 2,
  backoff: expo('50ms'),
  timeout: '30s',
  keep: { completed: '1h', failed: '7d' },
  concurrency: 5,
  pace: { max: 3, per: '1s' },
});

const apps: INestApplicationContext[] = [];
let prefix = '';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await dropPrefix(redisUrl(), prefix);
});

describeRedis('pace across replicas on a real Redis', () => {
  it('keeps two apps working one queue inside one shared limit', async () => {
    prefix = uniquePrefix();

    const runs: { replica: string; at: number }[] = [];

    function replica(name: string): new () => object {
      @Worker(provider)
      class PaceWorker extends JobHost<typeof provider> {
        async handle(_job: JobOf<Jobs>): Promise<void> {
          runs.push({ replica: name, at: Date.now() });
          // Hold the slot a moment so the limiter's grants spread over both replicas.
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }

      return PaceWorker;
    }

    for (const name of ['a', 'b']) {
      apps.push(
        await bootApp({
          options: { redisUrl: redisUrl(), prefix },
          queues: [provider],
          providers: [replica(name)],
        }),
      );
    }

    const queue = apps[0]?.get<JobQueue<Jobs>>(queueToken(provider));
    const total = 12;

    for (let n = 0; n < total; n += 1) {
      await queue?.add('call', { n }, { dedupe: dedupe.none() });
    }

    await waitFor(() => runs.length === total, 20_000);

    // Both replicas took part, or one app alone with a limiter would pass.
    expect(new Set(runs.map((run) => run.replica)).size).toBe(2);

    // 12 jobs at 3 per second cannot finish in under three seconds.
    const times = runs.map((run) => run.at).sort((x, y) => x - y);

    expect((times.at(-1) ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(2_500);

    // No one-second window holds more than the limit, whichever replica ran the job.
    // A little slack for clock reads taken after the limiter let the job go.
    for (const [index, start] of times.entries()) {
      const inWindow = times.slice(index).filter((time) => time - start < 900).length;

      expect(inWindow).toBeLessThanOrEqual(3);
    }
  });
});
