/**
 * Bounded runs: every job attempt and every sweep tick gets an `AbortSignal`
 * and a deadline.
 *
 * A handler that never returns (a socket with no timeout, a lock that is
 * never released) holds its worker slot until the process dies, and a few of
 * them stop a queue. The runtime therefore stops waiting at the deadline,
 * whether or not the handler listens to its signal: the slot is freed and the
 * attempt fails with a `JobTimeoutError`. A handler that passes the signal on
 * (`fetch(url, { signal })`, a driver's abort option) also stops the work
 * itself; one that ignores it keeps running in the background until it
 * settles, with its result discarded.
 */

/** Thrown, and set as the signal's reason, when a job attempt or a sweep tick runs past its timeout. */
export class JobTimeoutError extends Error {
  override readonly name = 'JobTimeoutError';

  constructor(
    /** What timed out, as it appears in logs: `queue "mail" job "verify"` or `sweep "cleanup"`. */
    readonly subject: string,
    /** The timeout that was exceeded, in milliseconds. */
    readonly timeoutMs: number,
  ) {
    super(`${subject} ran past its ${timeoutMs} ms timeout.`);
  }
}

/**
 * The signal's reason when the process is shutting down and the drain timeout
 * ran out. The runtime hands the job back to the queue without spending an
 * attempt; another worker runs it again.
 */
export class JobShutdownError extends Error {
  override readonly name = 'JobShutdownError';

  constructor() {
    super('The worker is shutting down; the job is handed back to the queue.');
  }
}

/** Whether `error` is the shutdown abort, here or after a handler re-threw the signal's reason. */
export function isShutdownAbort(error: unknown): error is JobShutdownError {
  return error instanceof JobShutdownError;
}

export interface BoundOptions {
  readonly timeoutMs: number;
  /** Builds the error the run fails with at the deadline. */
  readonly onTimeout: () => Error;
  /**
   * BullMQ's cancellation of the job. The runtime only cancels at the drain
   * timeout, so the run then fails with a `JobShutdownError`.
   */
  readonly cancel?: AbortSignal | undefined;
  /**
   * Called once when the work has still not settled `lingerGraceMs` after the
   * abort: the handler ignores its signal and keeps running beside the retry.
   */
  readonly onLinger?: (reason: unknown) => void;
  /** Defaults to `ABORT_GRACE_MS`. */
  readonly lingerGraceMs?: number | undefined;
}

/**
 * How long a handler has, after its signal aborted, to settle before the
 * runtime warns that it is still running (beside the retry or the next worker).
 */
export const ABORT_GRACE_MS = 5_000;

/** A deadline for one run: the signal to hand the handler, and a race against it. */
export interface Bound {
  /** Aborts at the deadline (reason `JobTimeoutError`) or on cancellation (`JobShutdownError`). */
  readonly signal: AbortSignal;
  /**
   * Settles with `work`, or rejects with the abort reason as soon as the
   * signal aborts. Work still running `lingerGraceMs` after an abort is
   * reported through `onLinger`.
   */
  race<T>(work: Promise<T>): Promise<T>;
  /** Clears the deadline and the listener. Call it when the run is over; a pending linger check stays. */
  dispose(): void;
}

/**
 * Starts the deadline of one run. A handler that ignores the signal does not
 * hold the caller: `race` rejects at the abort, and the handler's own outcome,
 * whenever it comes, is dropped (never an unhandled rejection).
 */
export function bound(options: BoundOptions): Bound {
  const controller = new AbortController();

  let rejectAbort: (reason: unknown) => void = () => undefined;

  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });

  aborted.catch(() => undefined);

  let settled = false;

  const abort = (reason: unknown): void => {
    if (controller.signal.aborted) return;

    controller.abort(reason);
    rejectAbort(reason);

    if (settled || options.onLinger === undefined) return;

    const onLinger = options.onLinger;

    setTimeout(() => {
      if (!settled) onLinger(reason);
    }, options.lingerGraceMs ?? ABORT_GRACE_MS).unref();
  };

  const timer = setTimeout(() => abort(options.onTimeout()), options.timeoutMs);
  const onCancel = (): void => abort(new JobShutdownError());

  if (options.cancel?.aborted === true) onCancel();
  else options.cancel?.addEventListener('abort', onCancel, { once: true });

  return {
    signal: controller.signal,
    race: (work) => {
      const markSettled = (): void => {
        settled = true;
      };

      work.then(markSettled, markSettled);

      return Promise.race([work, aborted]);
    },
    dispose: () => {
      clearTimeout(timer);
      options.cancel?.removeEventListener('abort', onCancel);
    },
  };
}
