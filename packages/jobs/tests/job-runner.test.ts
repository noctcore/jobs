import { DelayedError, RATE_LIMIT_ERROR, UnrecoverableError, type Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';

import {
  JobHost,
  isFinalAttempt,
  isQueuePauseSignal,
  type JobOf,
  type JobRun,
} from '../src/job-host';
import { ENVELOPE_KEY } from '../src/job-context';
import { STALLED_REASON, recordFailure, runJob, type RunDeps } from '../src/job-runner';
import type { QueueDefinition } from '../src/policy';
import type { FailureContext, JobsMetrics } from '../src/telemetry';
import { JobShutdownError, JobTimeoutError } from '../src/timeouts';

type Jobs = { send: { to: string } };

type MailQueue = QueueDefinition<Jobs>;

function fakeJob(
  overrides: {
    attemptsMade?: number;
    attempts?: number;
    data?: unknown;
    finishedOn?: number;
    moveToDelayed?: (timestamp: number, token: string) => Promise<void>;
  } = {},
): Job {
  return {
    id: '7',
    name: 'send',
    queueName: 'mail',
    data: overrides.data ?? { to: 'someone' },
    attemptsMade: overrides.attemptsMade ?? 0,
    opts: { attempts: overrides.attempts ?? 3 },
    finishedOn: overrides.finishedOn,
    moveToDelayed: overrides.moveToDelayed ?? (async () => undefined),
  } as unknown as Job;
}

/** A handler that never settles on its own, like a call with no timeout. */
const forever = (): Promise<never> => new Promise<never>(() => undefined);

class Host extends JobHost<MailQueue> {
  readonly seen: JobRun[] = [];
  readonly finals: { job: JobRun; error: unknown }[] = [];

  constructor(private readonly behaviour: (job: JobOf<Jobs>) => Promise<unknown>) {
    super();
  }

  handle(job: JobOf<Jobs>): Promise<unknown> {
    this.seen.push(job);

    return this.behaviour(job);
  }

  override onFinalFailure(job: JobOf<Jobs>, error: unknown): void {
    this.finals.push({ job, error });
  }
}

function deps(extra: Partial<RunDeps> = {}): RunDeps & {
  metrics: Required<JobsMetrics>;
  reports: { error: unknown; context: FailureContext }[];
} {
  const reports: { error: unknown; context: FailureContext }[] = [];

  const metrics = {
    jobAttempt: vi.fn(),
    jobFailed: vi.fn(),
    jobStalled: vi.fn(),
    sweepFailed: vi.fn(),
    sweepSucceeded: vi.fn(),
  };

  return {
    telemetry: {
      metrics,
      errors: { report: (error, context) => reports.push({ error, context }) },
    },
    context: undefined,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    timeoutMs: 5_000,
    metrics,
    reports,
    ...extra,
  };
}

/**
 * What BullMQ does with an error the processor threw: it stores the failure
 * (a retry, or the failed set with finishedOn), counts the attempt, then
 * emits `failed`, whose listener is recordFailure.
 */
async function runAsBullMq(host: JobHost, job: Job, d: RunDeps): Promise<unknown> {
  const error = await runJob(host, job, d).then(
    () => undefined,
    (e: unknown) => e,
  );

  if (!(error instanceof Error) || isQueuePauseSignal(error) || error instanceof DelayedError) {
    return error;
  }

  const final = isFinalAttempt(job, error);
  const stored = job as { attemptsMade: number; finishedOn?: number };

  stored.attemptsMade += 1;

  if (final) stored.finishedOn = Date.now();

  await recordFailure(host, job, error, d);

  return error;
}

describe('isFinalAttempt', () => {
  it('counts the running attempt the way BullMQ does', () => {
    expect(isFinalAttempt({ attemptsMade: 0, opts: { attempts: 3 } }, new Error('x'))).toBe(false);
    expect(isFinalAttempt({ attemptsMade: 2, opts: { attempts: 3 } }, new Error('x'))).toBe(true);
    expect(isFinalAttempt({ attemptsMade: 0, opts: {} }, new Error('x'))).toBe(true);
  });

  it('treats UnrecoverableError as final and a queue pause as never final', () => {
    expect(
      isFinalAttempt({ attemptsMade: 0, opts: { attempts: 3 } }, new UnrecoverableError('x')),
    ).toBe(true);

    expect(
      isFinalAttempt({ attemptsMade: 2, opts: { attempts: 3 } }, new Error(RATE_LIMIT_ERROR)),
    ).toBe(false);
  });
});

describe('runJob', () => {
  it('hands the handler a typed view with the envelope stripped and records the attempt', async () => {
    const host = new Host(async () => 'sent');
    const d = deps();
    const job = fakeJob({ data: { to: 'x', [ENVELOPE_KEY]: { v: 1, ctx: { requestId: 'r-1' } } } });

    await expect(runJob(host, job, d)).resolves.toBe('sent');

    expect(host.seen[0]).toMatchObject({
      name: 'send',
      data: { to: 'x' },
      attempt: 1,
      maxAttempts: 3,
      context: { requestId: 'r-1' },
    });

    expect(d.metrics.jobAttempt).toHaveBeenCalledWith(
      { queue: 'mail', job: 'send', ok: true },
      expect.any(Number),
    );

    expect(d.metrics.jobFailed).not.toHaveBeenCalled();
  });

  it('re-enters the producer context through the hook', async () => {
    let seen: string | undefined;
    const store = { current: undefined as Readonly<Record<string, string>> | undefined };

    const host = new Host(async () => {
      seen = store.current?.['requestId'];
    });

    const d = deps({
      context: {
        capture: () => undefined,
        run: (context, fn) => {
          store.current = context;

          try {
            return fn();
          } finally {
            store.current = undefined;
          }
        },
      },
    });

    await runJob(
      host,
      fakeJob({ data: { to: 'x', [ENVELOPE_KEY]: { v: 1, ctx: { requestId: 'r-9' } } } }),
      d,
    );

    expect(seen).toBe('r-9');
  });

  it('on a retryable failure: counts it as not final, reports nothing, calls no final hook', async () => {
    const host = new Host(async () => {
      throw new Error('relay down');
    });

    const d = deps();

    expect(await runAsBullMq(host, fakeJob({ attemptsMade: 0 }), d)).toHaveProperty(
      'message',
      'relay down',
    );

    expect(d.metrics.jobFailed).toHaveBeenCalledWith({
      queue: 'mail',
      job: 'send',
      final: false,
      reason: 'error',
    });

    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);
  });

  it('on the final attempt: reports once and calls onFinalFailure once', async () => {
    const host = new Host(async () => {
      throw new Error('relay down');
    });

    const d = deps();

    expect(await runAsBullMq(host, fakeJob({ attemptsMade: 2 }), d)).toHaveProperty(
      'message',
      'relay down',
    );

    expect(d.metrics.jobFailed).toHaveBeenCalledWith({
      queue: 'mail',
      job: 'send',
      final: true,
      reason: 'error',
    });

    expect(d.reports).toHaveLength(1);

    expect(d.reports[0]?.context).toMatchObject({
      kind: 'job',
      queue: 'mail',
      attempt: 3,
      maxAttempts: 3,
    });

    expect(host.finals).toHaveLength(1);
  });

  it('turns an error the host classifies as fatal into an UnrecoverableError', async () => {
    class Classifying extends Host {
      override classify(): 'fatal' {
        return 'fatal';
      }
    }

    const host = new Classifying(async () => {
      throw new Error('no such user');
    });

    const d = deps();

    const error = await runAsBullMq(host, fakeJob({ attemptsMade: 0 }), d);

    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toBe('no such user');
    expect(host.finals).toHaveLength(1);
  });

  it('lets a queue pause through without counting it as a failure', async () => {
    const host = new Host(async () => {
      throw new Error(RATE_LIMIT_ERROR);
    });

    const d = deps();

    expect(await runAsBullMq(host, fakeJob({ attemptsMade: 2 }), d)).toHaveProperty(
      'message',
      RATE_LIMIT_ERROR,
    );

    expect(d.metrics.jobFailed).not.toHaveBeenCalled();
    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);
  });

  it('never lets a throwing reporter or final hook change the outcome', async () => {
    class Throwing extends Host {
      override onFinalFailure(): void {
        throw new Error('hook broke');
      }
    }

    const host = new Throwing(async () => {
      throw new Error('relay down');
    });

    const d = deps({
      telemetry: {
        errors: {
          report: () => {
            throw new Error('reporter broke');
          },
        },
      },
    });

    expect(await runAsBullMq(host, fakeJob({ attemptsMade: 2 }), d)).toHaveProperty(
      'message',
      'relay down',
    );

    expect(d.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('wraps the attempt in a span that continues the producer trace', async () => {
    const calls: { name: string; carrier: Readonly<Record<string, string>> }[] = [];

    const host = new Host(async () => {
      throw new Error('boom');
    });

    const span = { recordException: vi.fn(), setError: vi.fn(), addEvent: vi.fn() };

    const d = deps({
      telemetry: {
        tracing: {
          inject: () => undefined,
          runInSpan: (name, _attributes, carrier, fn) => {
            calls.push({ name, carrier });

            return fn(span);
          },
        },
      },
    });

    const job = fakeJob({
      data: { to: 'x', [ENVELOPE_KEY]: { v: 1, trace: { traceparent: 'tp' } } },
    });

    await expect(runJob(host, job, d)).rejects.toThrow('boom');
    expect(calls).toEqual([{ name: 'jobs.process mail', carrier: { traceparent: 'tp' } }]);
    expect(span.recordException).toHaveBeenCalledOnce();
    expect(span.setError).toHaveBeenCalledWith('boom');
  });

  it('warns about a malformed envelope and still runs the job', async () => {
    const host = new Host(async () => 'ok');
    const d = deps();

    await runJob(host, fakeJob({ data: { to: 'x', [ENVELOPE_KEY]: 'tampered' } }), d);
    expect(d.logger.warn).toHaveBeenCalledOnce();
    expect(host.seen[0]?.context).toEqual({});
  });

  it('hands the handler a signal that is live while the attempt runs', async () => {
    let signal: AbortSignal | undefined;

    const host = new Host(async (job) => {
      signal = job.signal;

      return signal.aborted;
    });

    await expect(runJob(host, fakeJob(), deps())).resolves.toBe(false);
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('runJob: the timeout', () => {
  it('fails a handler that never returns with a JobTimeoutError, retried like any failure', async () => {
    let signal: AbortSignal | undefined;

    const host = new Host((job) => {
      signal = job.signal;

      return forever();
    });

    const d = deps({ timeoutMs: 30 });
    const error = await runAsBullMq(host, fakeJob(), d);

    expect(error).toBeInstanceOf(JobTimeoutError);
    expect((error as Error).message).toBe('queue "mail" job "send" ran past its 30 ms timeout.');
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe(error);

    expect(d.metrics.jobFailed).toHaveBeenCalledWith({
      queue: 'mail',
      job: 'send',
      final: false,
      reason: 'timeout',
    });

    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);
  });

  it('reports a timeout on the last attempt as a final failure', async () => {
    const host = new Host(forever);
    const d = deps({ timeoutMs: 20 });

    expect(await runAsBullMq(host, fakeJob({ attemptsMade: 2 }), d)).toBeInstanceOf(
      JobTimeoutError,
    );

    expect(d.metrics.jobFailed).toHaveBeenCalledWith({
      queue: 'mail',
      job: 'send',
      final: true,
      reason: 'timeout',
    });

    expect(d.reports).toHaveLength(1);
    expect(host.finals[0]?.error).toBeInstanceOf(JobTimeoutError);
  });

  it('warns, naming the job, when a handler ignores its signal past the grace', async () => {
    const d = deps({ timeoutMs: 20, abortGraceMs: 30 });

    expect(await runAsBullMq(new Host(forever), fakeJob(), d)).toBeInstanceOf(JobTimeoutError);
    expect(d.logger.warn).not.toHaveBeenCalled();

    await vi.waitFor(() =>
      expect(d.logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Handler still running after its signal aborted/u),
        expect.objectContaining({
          queue: 'mail',
          job: 'send',
          jobId: '7',
          worker: 'Host',
          abortedBy: 'JobTimeoutError',
        }),
      ),
    );
  });

  it('does not warn about a handler that stops when its signal aborts', async () => {
    const d = deps({ timeoutMs: 20, abortGraceMs: 30 });

    const host = new Host(
      (job) =>
        new Promise((_resolve, reject) => {
          job.signal.addEventListener('abort', () => reject(job.signal.reason as Error));
        }),
    );

    expect(await runAsBullMq(host, fakeJob(), d)).toBeInstanceOf(JobTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it('labels a timeout the host classifies as fatal as a timeout', async () => {
    class Classifying extends Host {
      override classify(): 'fatal' {
        return 'fatal';
      }
    }

    const d = deps({ timeoutMs: 20 });

    expect(await runAsBullMq(new Classifying(forever), fakeJob(), d)).toBeInstanceOf(
      UnrecoverableError,
    );

    expect(d.metrics.jobFailed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'timeout' }),
    );
  });
});

describe('runJob: a tracing adapter that throws', () => {
  it('leaves no deadline timer behind when the adapter fails without running the attempt', async () => {
    vi.useFakeTimers();

    try {
      const d = deps({
        telemetry: {
          tracing: {
            inject: () => undefined,
            runInSpan: () => Promise.reject(new Error('tracer broke')),
          },
        },
      });

      await expect(runJob(new Host(async () => 'ok'), fakeJob(), d)).rejects.toThrow(
        'tracer broke',
      );

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runJob: shutdown', () => {
  it('hands an aborted job back without spending an attempt or counting a failure', async () => {
    const moved: { timestamp: number; token: string }[] = [];
    let signal: AbortSignal | undefined;

    const host = new Host((job) => {
      signal = job.signal;

      return forever();
    });

    const d = deps();
    const cancel = new AbortController();

    const job = fakeJob({
      moveToDelayed: async (timestamp, token) => {
        moved.push({ timestamp, token });
      },
    });

    const running = runJob(host, job, d, { token: 'tok', signal: cancel.signal });

    cancel.abort('shutdown');

    await expect(running).rejects.toBeInstanceOf(DelayedError);
    expect(signal?.reason).toBeInstanceOf(JobShutdownError);
    expect(moved).toEqual([{ timestamp: expect.any(Number) as number, token: 'tok' }]);
    expect(d.metrics.jobFailed).not.toHaveBeenCalled();
    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);

    expect(d.logger.warn).toHaveBeenCalledWith(
      'Job handed back to the queue at shutdown',
      expect.objectContaining({ jobId: '7' }),
    );
  });

  it('still lets BullMQ treat the job as moved when the hand-back fails', async () => {
    const d = deps();
    const cancel = new AbortController();

    const job = fakeJob({
      moveToDelayed: async () => {
        throw new Error('Missing lock for job 7');
      },
    });

    const running = runJob(new Host(forever), job, d, { token: 'tok', signal: cancel.signal });

    cancel.abort();

    await expect(running).rejects.toBeInstanceOf(DelayedError);

    expect(d.logger.warn).toHaveBeenCalledWith(
      'Could not hand a job back at shutdown; it will return as stalled',
      expect.objectContaining({ error: 'Missing lock for job 7' }),
    );
  });
});

describe('recordFailure', () => {
  it('records a job that stalled past the limit as a final failure', async () => {
    const host = new Host(async () => 'never called');
    const d = deps();
    const job = fakeJob({ attemptsMade: 1, finishedOn: Date.now() });

    await recordFailure(host, job, new UnrecoverableError(STALLED_REASON), d);

    expect(host.seen).toHaveLength(0);

    expect(d.metrics.jobFailed).toHaveBeenCalledExactlyOnceWith({
      queue: 'mail',
      job: 'send',
      final: true,
      reason: 'stalled',
    });

    expect(d.reports).toHaveLength(1);
    expect(d.reports[0]?.context).toMatchObject({ kind: 'job', jobId: '7', attempt: 1 });
    expect(host.finals).toHaveLength(1);
    expect(host.finals[0]?.job.signal.aborted).toBe(true);
  });

  it('counts a failure BullMQ will retry without reporting it', async () => {
    const host = new Host(async () => 'ok');
    const d = deps();

    await recordFailure(host, fakeJob({ attemptsMade: 1 }), new Error('cannot store result'), d);

    expect(d.metrics.jobFailed).toHaveBeenCalledWith({
      queue: 'mail',
      job: 'send',
      final: false,
      reason: 'error',
    });

    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);
  });

  it('still reports and calls onFinalFailure when the jobFailed metric throws', async () => {
    const host = new Host(async () => 'never called');
    const d = deps();

    vi.mocked(d.metrics.jobFailed).mockImplementation(() => {
      throw new Error('metrics backend down');
    });

    await expect(
      recordFailure(
        host,
        fakeJob({ attemptsMade: 3, finishedOn: Date.now() }),
        new Error('relay down'),
        d,
      ),
    ).resolves.toBeUndefined();

    expect(d.reports).toHaveLength(1);
    expect(host.finals).toHaveLength(1);

    expect(d.logger.warn).toHaveBeenCalledWith(
      'A failure hook threw; ignored',
      expect.objectContaining({ hook: 'JobsMetrics.jobFailed', error: 'metrics backend down' }),
    );
  });
});

describe('runJob alone', () => {
  it('never counts or reports a failure BullMQ has not stored yet', async () => {
    const host = new Host(async () => {
      throw new Error('relay down');
    });

    const d = deps();

    // The last attempt: before, this reported at once, even if BullMQ then
    // refused the move because the lock was lost.
    await expect(runJob(host, fakeJob({ attemptsMade: 2 }), d)).rejects.toThrow('relay down');
    expect(d.metrics.jobFailed).not.toHaveBeenCalled();
    expect(d.reports).toHaveLength(0);
    expect(host.finals).toHaveLength(0);
  });
});
