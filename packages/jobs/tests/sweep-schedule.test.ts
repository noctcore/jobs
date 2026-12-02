import { describe, expect, it } from 'vitest';

import { toRepeatOptions } from '../src/sweep-schedule';

describe('toRepeatOptions', () => {
  it('turns every into milliseconds', () => {
    expect(toRepeatOptions('beat', { every: '30s' })).toEqual({ every: 30_000 });
  });

  it('accepts a cron with an IANA zone, including a seconds field', () => {
    expect(toRepeatOptions('hourly', { cron: '0 * * * *', tz: 'Europe/Warsaw' })).toEqual({
      pattern: '0 * * * *',
      tz: 'Europe/Warsaw',
    });

    expect(toRepeatOptions('fast', { cron: '*/5 * * * * *', tz: 'UTC' })).toEqual({
      pattern: '*/5 * * * * *',
      tz: 'UTC',
    });
  });

  it('names the sweep, the field and the value of a bad cron pattern', () => {
    expect(() => toRepeatOptions('cleanup', { cron: 'not a cron', tz: 'UTC' })).toThrow(
      /sweep "cleanup" has an invalid cron pattern: cron "not a cron"/u,
    );

    expect(() => toRepeatOptions('cleanup', { cron: '61 * * * *', tz: 'UTC' })).toThrow(
      /sweep "cleanup" has an invalid cron pattern: cron "61 \* \* \* \*"/u,
    );
  });

  it('names the sweep, the field and the value of an unknown time zone', () => {
    expect(() => toRepeatOptions('cleanup', { cron: '0 * * * *', tz: 'Mars/Phobos' })).toThrow(
      /sweep "cleanup" has an unknown time zone: tz "Mars\/Phobos"/u,
    );
  });

  it('refuses a pattern that can never fire', () => {
    expect(() => toRepeatOptions('feb', { cron: '0 0 30 2 *', tz: 'UTC' })).toThrow(
      /sweep "feb" has an invalid cron pattern|never fires/u,
    );
  });

  it('refuses an empty cron or zone', () => {
    expect(() => toRepeatOptions('x', { cron: ' ', tz: 'UTC' })).toThrow(/needs both/u);
    expect(() => toRepeatOptions('x', { cron: '0 * * * *', tz: '' })).toThrow(/needs both/u);
  });
});
