import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterEach, expect, it } from 'vitest';

import { JobsRuntime, Sweep, type SweepContext, type SweepSchedule } from '../../src';
import {
  bootApp,
  describeRedis,
  dropPrefix,
  redisUrl,
  uniquePrefix,
  waitFor,
} from '../support/redis';

const BOOT_BOUND_MS = 4_000;

const apps: INestApplicationContext[] = [];
let prefix = '';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await dropPrefix(redisUrl(), prefix);
});

function sweeps(
  declared: readonly { readonly name: string; readonly schedule: SweepSchedule }[],
  ran: string[] = [],
): new () => object {
  @Injectable()
  class Declared {}

  declared.forEach(({ name, schedule }, index) => {
    const method = `sweep${index}`;

    Object.defineProperty(Declared.prototype, method, {
      value: (ctx: SweepContext): void => void ran.push(ctx.name),
      writable: true,
      configurable: true,
    });

    const descriptor = Object.getOwnPropertyDescriptor(Declared.prototype, method);

    if (descriptor !== undefined) {
      Sweep(name, schedule)(Declared.prototype, method, descriptor);
    }
  });

  return Declared;
}

function schedulerKeys(): Promise<string[]> {
  const url = new URL(redisUrl());

  const inspect = new Queue('jobs-sweeps', {
    connection: { host: url.hostname, port: Number(url.port) },
    prefix,
  });

  return inspect
    .getJobSchedulers()
    .then((all) => all.map((s) => s.key))
    .finally(() => inspect.close());
}

async function bootFailure(
  declared: Parameters<typeof sweeps>[0],
): Promise<{ error: Error; elapsedMs: number }> {
  const started = performance.now();

  try {
    apps.push(
      await bootApp({
        options: { redisUrl: redisUrl(), prefix },
        providers: [sweeps(declared)],
      }),
    );
  } catch (error) {
    return { error: error as Error, elapsedMs: performance.now() - started };
  }

  throw new Error('boot succeeded but should have failed');
}

describeRedis('sweep schedule validation at boot', () => {
  it('fails the boot naming the sweep when a cron pattern is invalid', async () => {
    prefix = uniquePrefix();

    const { error, elapsedMs } = await bootFailure([
      { name: 'good-before', schedule: { every: '1h' } },
      { name: 'bad-cron', schedule: { cron: 'not a cron', tz: 'UTC' } },
      { name: 'good-after', schedule: { every: '1h' } },
    ]);

    expect(error.message).toMatch(
      /sweep "bad-cron" has an invalid cron pattern: cron "not a cron"/u,
    );

    // Nothing was half-scheduled: no scheduler reached Redis.
    expect(elapsedMs).toBeLessThan(BOOT_BOUND_MS);
    expect(await schedulerKeys()).toEqual([]);
  });

  it('fails the boot naming the sweep when a time zone is unknown', async () => {
    prefix = uniquePrefix();

    const { error, elapsedMs } = await bootFailure([
      { name: 'bad-zone', schedule: { cron: '0 * * * *', tz: 'Mars/Phobos' } },
      { name: 'good-after', schedule: { every: '1h' } },
    ]);

    expect(error.message).toMatch(/sweep "bad-zone" has an unknown time zone: tz "Mars\/Phobos"/u);
    expect(elapsedMs).toBeLessThan(BOOT_BOUND_MS);
    expect(await schedulerKeys()).toEqual([]);
  });

  it('schedules and runs a valid { cron, tz } sweep next to an every sweep', async () => {
    prefix = uniquePrefix();

    const ran: string[] = [];

    const app = await bootApp({
      options: { redisUrl: redisUrl(), prefix },
      providers: [
        sweeps(
          [
            // Every second, so the test does not wait for a minute boundary.
            { name: 'cron-sweep', schedule: { cron: '* * * * * *', tz: 'Europe/Warsaw' } },
            { name: 'every-sweep', schedule: { every: '1h' } },
          ],
          ran,
        ),
      ],
    });

    apps.push(app);

    expect(app.get(JobsRuntime).scheduledSweeps).toEqual(['cron-sweep', 'every-sweep']);
    expect((await schedulerKeys()).sort()).toEqual(['cron-sweep', 'every-sweep']);

    await waitFor(() => ran.filter((name) => name === 'cron-sweep').length >= 2, 10_000);
  });
});
