import type { Logger } from '@nestjs/common';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';

import { now } from './clock';
import { isFinalAttempt, isQueuePauseSignal, type JobHost, type JobRun } from './job-host';
import { openJobData, type JobContextHook } from './job-context';
import type { FailureReason, JobsTelemetry, JobSpan } from './telemetry';
import { JobTimeoutError, bound, isShutdownAbort } from './timeouts';

/**
 * Runs one attempt of one job through its host: the envelope is opened, the
 * producer's context re-entered, the attempt bounded by the queue's timeout
 * and wrapped in a span, and the outcome recorded. Lives apart from the Nest
 * wiring so it can be tested with a plain object standing in for a BullMQ job.
 *
 * A job can also fail without `handle()` throwing: BullMQ fails a job that
 * stalled more often than it allows (its worker died or lost the lock) when
 * the next worker fetches it, and never calls the processor.
 * `reportUnrunFailure` gives those the same metric, report and
 * `onFinalFailure`, and `accounted` keeps a failure `runJob` already recorded
 * from being recorded twice.
 */

export interface RunDeps {
  readonly telemetry: JobsTelemetry;
  readonly context: JobContextHook | undefined;
  readonly logger: Pick<Logger, 'log' | 'warn' | 'error'>;
  /** The queue's attempt timeout. */
  readonly timeoutMs: number;
  /** Jobs whose failure this attempt already recorded, for the worker's `failed` listener. */
  readonly accounted: WeakSet<Job>;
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toFatal(error: unknown): UnrecoverableError {
  const fatalError = new UnrecoverableError(errorMessage(error));

  Object.defineProperty(fatalError, 'cause', { value: error, enumerable: false });

  return fatalError;
}

function failureReason(error: unknown): FailureReason {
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
  readonly trace: Readonly<Record<string, string>>;
  readonly fields: { queue: string; job: string; jobId: string };
  readonly labels: { queue: string; job: string };
}

function openRun(job: Job, signal: AbortSignal, deps: RunDeps): Opened {
  const opened = openJobData(job.data);
  const jobId = job.id ?? 'unknown';
  const fields = { queue: job.queueName, job: job.name, jobId };

  if (opened.dropped) {
    deps.logger.warn('Dropped a malformed job context envelope; the job runs without it', fields);
  }

  const run: JobRun = {
    name: job.name,
    data: opened.data,
    id: jobId,
    queue: job.queueName,
    attempt: job.attemptsMade + 1,
    maxAttempts: job.opts.attempts ?? 1,
    context: opened.ctx,
    signal,
    raw: job,
  };

  return { run, trace: opened.trace, fields, labels: { queue: job.queueName, job: job.name } };
}

/** The error report and `onFinalFailure`, once per job that failed for good. */
async function reportFinal(host: JobHost, opened: Opened, error: unknown, deps: RunDeps) {
  const { run, fields, labels } = opened;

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

/**
 * Hands a job (or a sweep tick) back to the queue at shutdown without
 * spending an attempt. It becomes due at once, so another worker (or this
 * app's next boot) runs it. Returns the error that tells BullMQ the job was
 * moved on purpose, for the processor to throw.
 */
export async function handBack(
  job: Job,
  token: string | undefined,
  logger: Pick<Logger, 'warn'>,
  fields: Record<string, unknown>,
): Promise<DelayedError> {
  try {
    if (token === undefined) throw new Error('no lock token');

    await job.moveToDelayed(now().getTime(), token);
    logger.warn('Job handed back to the queue at shutdown', fields);
  } catch (error) {
    // The lock is gone: the stalled check returns the job to the queue.
    logger.warn('Could not hand a job back at shutdown; it will return as stalled', {
      ...fields,
      error: errorMessage(error),
    });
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

  const opened = openRun(job, deadline.signal, deps);

  const attempt = async (span: JobSpan | undefined): Promise<unknown> => {
    const started = performance.now();
    let ok = false;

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

      const final = isFinalAttempt(job, error);
      const reason = failureReason(error);

      deps.accounted.add(job);
      span?.recordException(error);
      span?.setError(errorMessage(error));
      metrics?.jobFailed?.({ ...opened.labels, final, reason });

      deps.logger.error(final ? 'Job failed for good' : 'Job attempt failed; it will be retried', {
        ...opened.fields,
        attempt: opened.run.attempt,
        maxAttempts: opened.run.maxAttempts,
        reason,
        error: errorMessage(error),
      });

      if (final) await reportFinal(host, opened, error, deps);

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
      'messaging.message.id': opened.run.id,
      'messaging.bullmq.job.attempt': opened.run.attempt,
    },
    opened.trace,
    attempt,
  );
}

/**
 * Records a job that BullMQ failed without this worker's `handle()` throwing
 * for that attempt: a job that stalled more often than allowed (failed by the
 * next worker that fetched it, before the processor), or a result BullMQ
 * could not store. Called from the worker's `failed` event, after the job is
 * in Redis's failed or retry set. Skips a failure `runJob` already recorded.
 */
export async function reportUnrunFailure(
  host: JobHost,
  job: Job,
  error: Error,
  deps: RunDeps,
): Promise<void> {
  if (deps.accounted.has(job)) return;

  deps.accounted.add(job);

  // BullMQ sets finishedOn only when the job reached the failed set for good.
  const final = job.finishedOn !== undefined;
  const reason: FailureReason = error.message === STALLED_REASON ? 'stalled' : 'error';
  const opened = openRun(job, AbortSignal.abort(error), deps);
  // attemptsMade already counts the failed attempt here.
  const run = { ...opened.run, attempt: Math.max(job.attemptsMade, 1) };
  const view: Opened = { ...opened, run };

  deps.telemetry.metrics?.jobFailed?.({ ...view.labels, final, reason });

  deps.logger.error(final ? 'Job failed for good' : 'Job attempt failed; it will be retried', {
    ...view.fields,
    attempt: run.attempt,
    maxAttempts: run.maxAttempts,
    reason,
    error: error.message,
  });

  if (final) await reportFinal(host, view, error, deps);
}

/** The failed reason BullMQ gives a job that stalled more often than `maxStalledCount` allows. */
export const STALLED_REASON = 'job stalled more than allowable limit';
