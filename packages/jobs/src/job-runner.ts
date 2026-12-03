import type { Logger } from '@nestjs/common';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';

import { now } from './clock';
import { isQueuePauseSignal, type JobHost, type JobRun } from './job-host';
import { openJobData, type JobContextHook } from './job-context';
import type { FailureReason, JobsTelemetry, JobSpan } from './telemetry';
import { JobTimeoutError, bound, isShutdownAbort } from './timeouts';

/**
 * Runs one attempt of one job through its host, and records how jobs fail.
 * Lives apart from the Nest wiring so it can be tested with a plain object
 * standing in for a BullMQ job.
 *
 * `runJob` opens the envelope, re-enters the producer's context, bounds the
 * attempt by the queue's timeout and wraps it in a span. It does NOT count or
 * report a failure: BullMQ may still be unable to record it (the job's lock
 * was lost, so the move to the failed set is refused and the stalled check
 * runs the job again), and a failure reported before BullMQ confirmed it can
 * be reported twice, or followed by a success.
 *
 * `recordFailure` runs from the worker's `failed` event, which BullMQ emits
 * once per failure it has stored: a retry scheduled or the job in the failed
 * set. It is the one place that counts a failure and, when it is final, calls
 * the error reporter and `onFinalFailure`, so every final failure is reported
 * exactly once, including a job BullMQ failed without calling the processor
 * (it stalled more often than `maxStalledCount` allows).
 */

export interface RunDeps {
  readonly telemetry: JobsTelemetry;
  readonly context: JobContextHook | undefined;
  readonly logger: Pick<Logger, 'log' | 'warn' | 'error'>;
  /** The queue's attempt timeout. */
  readonly timeoutMs: number;
  /** How long a handler may run on after its abort before a warning. Defaults to `ABORT_GRACE_MS`. */
  readonly abortGraceMs?: number;
}

/** What BullMQ hands the processor besides the job. */
export interface RunControl {
  /** The lock token, needed to hand a job back at shutdown. */
  readonly token?: string | undefined;
  /** BullMQ's cancellation; the runtime cancels running jobs at the drain timeout. */
  readonly signal?: AbortSignal | undefined;
}

/** The failed reason BullMQ gives a job that stalled more often than `maxStalledCount` allows. */
export const STALLED_REASON = 'job stalled more than allowable limit';

/** How long a hand-back at shutdown may take before the job is left to the stalled check. */
export const HAND_BACK_TIMEOUT_MS = 1_500;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toFatal(error: unknown): UnrecoverableError {
  const fatalError = new UnrecoverableError(errorMessage(error));

  Object.defineProperty(fatalError, 'cause', { value: error, enumerable: false });

  return fatalError;
}

function failureReason(error: Error): FailureReason {
  if (error.message === STALLED_REASON) return 'stalled';

  if (error instanceof JobTimeoutError) return 'timeout';

  return error instanceof UnrecoverableError && error.cause instanceof JobTimeoutError
    ? 'timeout'
    : 'error';
}

/** Runs `fn` safely: a hook that throws is logged, never allowed to change the outcome. */
async function guarded(
  logger: RunDeps['logger'],
  what: string,
  fn: () => unknown,
  fields: Record<string, unknown>,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    logger.warn('A failure hook threw; ignored', {
      ...fields,
      hook: what,
      error: errorMessage(error),
    });
  }
}

interface Opened {
  readonly run: JobRun;
  readonly dropped: boolean;
  readonly fields: { queue: string; job: string; jobId: string };
  readonly labels: { queue: string; job: string };
}

function openRun(job: Job, signal: AbortSignal, attempt: number): Opened {
  const opened = openJobData(job.data);
  const jobId = job.id ?? 'unknown';

  const run: JobRun = {
    name: job.name,
    data: opened.data,
    id: jobId,
    queue: job.queueName,
    attempt,
    maxAttempts: job.opts.attempts ?? 1,
    context: opened.ctx,
    signal,
    raw: job,
  };

  return {
    run,
    dropped: opened.dropped,
    fields: { queue: job.queueName, job: job.name, jobId },
    labels: { queue: job.queueName, job: job.name },
  };
}

/**
 * Hands a job (or a sweep tick) back to the queue at shutdown without
 * spending an attempt. It becomes due at once, so another worker (or this
 * app's next boot) runs it. Bounded by `HAND_BACK_TIMEOUT_MS`: with Redis
 * unreachable the move would wait forever, and the job is then left to the
 * stalled check. Returns the error that tells BullMQ the job was moved on
 * purpose, for the processor to throw.
 */
export async function handBack(
  job: Job,
  token: string | undefined,
  logger: Pick<Logger, 'warn'>,
  fields: Record<string, unknown>,
): Promise<DelayedError> {
  let timer: NodeJS.Timeout | undefined;

  try {
    if (token === undefined) throw new Error('no lock token');

    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Redis did not answer within ${HAND_BACK_TIMEOUT_MS} ms`)),
        HAND_BACK_TIMEOUT_MS,
      );
    });

    const moved = job.moveToDelayed(now().getTime(), token);

    moved.catch(() => undefined);
    await Promise.race([moved, timedOut]);
    logger.warn('Job handed back to the queue at shutdown', fields);
  } catch (error) {
    // The lock is gone or Redis is unreachable: the stalled check returns the job.
    logger.warn('Could not hand a job back at shutdown; it will return as stalled', {
      ...fields,
      error: errorMessage(error),
    });
  } finally {
    clearTimeout(timer);
  }

  return new DelayedError();
}

export async function runJob(
  host: JobHost,
  job: Job,
  deps: RunDeps,
  control: RunControl = {},
): Promise<unknown> {
  const { metrics, tracing } = deps.telemetry;
  const subject = `queue "${job.queueName}" job "${job.name}"`;

  // The deadline starts inside the attempt, so a tracing adapter that fails
  // before running it leaves no timer behind.
  const attempt = async (span: JobSpan | undefined): Promise<unknown> => {
    const deadline = bound({
      timeoutMs: deps.timeoutMs,
      onTimeout: () => new JobTimeoutError(subject, deps.timeoutMs),
      cancel: control.signal,
      lingerGraceMs: deps.abortGraceMs,
      onLinger: (reason) =>
        deps.logger.warn(
          'Handler still running after its signal aborted; it overlaps the retry. Pass job.signal on and keep the handler idempotent',
          {
            queue: job.queueName,
            job: job.name,
            jobId: job.id ?? 'unknown',
            worker: host.constructor.name,
            abortedBy: reason instanceof Error ? reason.name : String(reason),
          },
        ),
    });

    const opened = openRun(job, deadline.signal, job.attemptsMade + 1);
    const started = performance.now();
    let ok = false;

    if (opened.dropped) {
      deps.logger.warn(
        'Dropped a malformed job context envelope; the job runs without it',
        opened.fields,
      );
    }

    try {
      const handle = (): Promise<unknown> => host.handle(opened.run as never);

      const result = await deadline.race(
        Promise.resolve().then(() =>
          deps.context !== undefined && Object.keys(opened.run.context).length > 0
            ? deps.context.run(opened.run.context, handle)
            : handle(),
        ),
      );

      ok = true;

      return result;
    } catch (thrown) {
      if (isQueuePauseSignal(thrown)) {
        // The handler paused the queue and handed the job back: no attempt was
        // used and nothing failed, so it is not counted, reported or logged.
        span?.addEvent('jobs.queue_paused');

        throw thrown;
      }

      if (deadline.signal.aborted && isShutdownAbort(deadline.signal.reason)) {
        span?.addEvent('jobs.handed_back');

        throw await handBack(job, control.token, deps.logger, {
          ...opened.fields,
          attempt: opened.run.attempt,
        });
      }

      const error =
        !(thrown instanceof UnrecoverableError) && host.classify?.(thrown) === 'fatal'
          ? toFatal(thrown)
          : thrown;

      span?.recordException(error);
      span?.setError(errorMessage(error));

      // Counted and reported by recordFailure once BullMQ has stored it.
      throw error;
    } finally {
      deadline.dispose();
      metrics?.jobAttempt?.({ ...opened.labels, ok }, (performance.now() - started) / 1_000);
    }
  };

  if (tracing === undefined) return attempt(undefined);

  return tracing.runInSpan(
    `jobs.process ${job.queueName}`,
    {
      'messaging.system': 'bullmq',
      'messaging.destination.name': job.queueName,
      'messaging.bullmq.job.name': job.name,
      'messaging.message.id': job.id ?? 'unknown',
      'messaging.bullmq.job.attempt': job.attemptsMade + 1,
    },
    openJobData(job.data).trace,
    attempt,
  );
}

/**
 * Records one failure BullMQ has stored, from the worker's `failed` event:
 * the metric and the log line always, and on a final failure the error
 * reporter and `onFinalFailure`. BullMQ emits the event once per stored
 * failure (never when the move was refused because the lock was lost), so
 * each final failure reaches the reporter and the hook exactly once.
 */
export async function recordFailure(
  host: JobHost,
  job: Job,
  error: Error,
  deps: Pick<RunDeps, 'telemetry' | 'logger'>,
): Promise<void> {
  // BullMQ sets finishedOn only when the job reached the failed set for good.
  const final = job.finishedOn !== undefined;
  const reason = failureReason(error);

  // attemptsMade already counts the failed attempt here.
  const { run, fields, labels } = openRun(
    job,
    AbortSignal.abort(error),
    Math.max(job.attemptsMade, 1),
  );

  // A throwing metric must not cost the report or the hook below.
  await guarded(
    deps.logger,
    'JobsMetrics.jobFailed',
    () => deps.telemetry.metrics?.jobFailed?.({ ...labels, final, reason }),
    fields,
  );

  deps.logger.error(final ? 'Job failed for good' : 'Job attempt failed; it will be retried', {
    ...fields,
    attempt: run.attempt,
    maxAttempts: run.maxAttempts,
    reason,
    error: error.message,
  });

  if (!final) return;

  await guarded(
    deps.logger,
    'ErrorReporter.report',
    () =>
      deps.telemetry.errors?.report(error, {
        kind: 'job',
        ...labels,
        jobId: run.id,
        attempt: run.attempt,
        maxAttempts: run.maxAttempts,
        context: run.context,
      }),
    fields,
  );

  await guarded(
    deps.logger,
    'onFinalFailure',
    () => host.onFinalFailure?.(run as never, error),
    fields,
  );
}
