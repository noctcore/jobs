import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterEach, expect, it } from 'vitest';

import { Sweep, type SweepContext } from '../../src';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';

/**
 * A rolling deploy that renames a sweep (sweeps.mdx, "Renamed and deleted
 * sweeps"): replicas of the old version and of the new version share the
 * sweeps queue for a while. Each boot reconciles the schedulers to the sweeps
 * that version declares.
 */

const apps: INestApplicationContext[] = [];
let prefix = '';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await dropPrefix(redisUrl(), prefix);
});

function version(sweepName: string, ran: string[]): new () => object {
  @Injectable()
  class Sweeps {
    @Sweep(sweepName, { every: '400ms' })
    async tick(ctx: SweepContext): Promise<void> {
      ran.push(`${sweepName}:${ctx.jobId}`);
    }
  }

  return Sweeps;
}

async function boot(sweepName: string, ran: string[]): Promise<void> {
  apps.push(
    await bootApp({
      options: { redisUrl: redisUrl(), prefix },
      providers: [version(sweepName, ran)],
    }),
  );
}

describeRedis('a renamed sweep during a rolling deploy', () => {
  // Pins current behaviour: a late old replica removes the new name (sweeps.mdx
  // describes this under "Renamed and deleted sweeps").
  it('each boot reconciles to its own sweeps: a late old replica removes the new name, the next new boot removes the old one', async () => {
    prefix = uniquePrefix();

    const ran: string[] = [];

    const inspect = new Queue('jobs-sweeps', {
      connection: { url: redisUrl() } as never,
      prefix,
    });

    const keys = async (): Promise<string[]> =>
      (await inspect.getJobSchedulers()).map((scheduler) => scheduler.key).sort();

    try {
      // The old version is running first.
      await boot('old-name', ran);
      expect(await keys()).toEqual(['old-name']);

      // The first new replica removes the old scheduler and adds its own.
      await boot('new-name', ran);
      expect(await keys()).toEqual(['new-name']);

      // An old replica that starts after it reconciles too: it re-adds what it
      // knows and removes what it does not, which is the new name.
      await boot('old-name', ran);
      expect(await keys()).toEqual(['old-name']);

      // The next new boot removes it again.
      await boot('new-name', ran);
      expect(await keys()).toEqual(['new-name']);

      // Once it is gone it stops firing, even though old replicas still run.
      await waitFor(() => ran.some((entry) => entry.startsWith('new-name:')), 10_000);

      const before = ran.filter((entry) => entry.startsWith('old-name:')).length;

      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(ran.filter((entry) => entry.startsWith('old-name:')).length).toBe(before);
    } finally {
      await inspect.close();
    }
  });

  it('runs each tick of the new name at most once while old and new replicas share the queue', async () => {
    prefix = uniquePrefix();

    const ran: string[] = [];

    await boot('old-name', ran);
    await boot('new-name', ran);

    await waitFor(() => ran.filter((entry) => entry.startsWith('new-name:')).length >= 3, 15_000);

    // An old replica that picks up a new-name tick skips it (it does not
    // declare that sweep); a tick is never run twice.
    expect(new Set(ran).size).toBe(ran.length);
  });
});
