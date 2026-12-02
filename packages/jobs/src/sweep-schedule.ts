import { defaultRepeatStrategy } from 'bullmq';

import { now } from './clock';
import type { SweepSchedule } from './decorators';
import { toMilliseconds } from './duration';

/** What BullMQ's job scheduler is given for one sweep. */
export type RepeatOptions = { pattern: string; tz: string } | { every: number };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isKnownTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });

    return true;
  } catch {
    return false;
  }
}

/**
 * Turns a sweep's schedule into BullMQ repeat options, and throws at once when
 * it cannot run. No Redis is involved: a typo in a cron pattern or a time zone
 * is a configuration error, so it fails the boot with the sweep, the field and
 * the value, and never reaches the Redis retry loop (which would report it as
 * an outage and block every sweep declared after it).
 *
 * The cron pattern is checked by BullMQ's own default repeat strategy, so what
 * is accepted here is exactly what the scheduler accepts later.
 */
export function toRepeatOptions(name: string, schedule: SweepSchedule): RepeatOptions {
  if (schedule.every !== undefined) {
    return { every: toMilliseconds(schedule.every, `sweep "${name}" every`) };
  }

  const { cron, tz } = schedule;

  if (cron.trim() === '' || tz.trim() === '') {
    throw new TypeError(`sweep "${name}" needs both a cron pattern and a time zone.`);
  }

  if (!isKnownTimeZone(tz)) {
    throw new TypeError(
      `sweep "${name}" has an unknown time zone: tz "${tz}" is not an IANA zone (for example "UTC" or "Europe/Warsaw").`,
    );
  }

  let next: number | undefined;

  try {
    next = defaultRepeatStrategy(now().getTime(), { pattern: cron, tz });
  } catch (error) {
    throw new TypeError(
      `sweep "${name}" has an invalid cron pattern: cron "${cron}" (${errorMessage(error)}).`,
      { cause: error },
    );
  }

  if (next === undefined) {
    throw new TypeError(`sweep "${name}" has a cron pattern that never fires: cron "${cron}".`);
  }

  return { pattern: cron, tz };
}
