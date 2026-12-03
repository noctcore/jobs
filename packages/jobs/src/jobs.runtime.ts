import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import { DiscoveryService, MetadataScanner, ModuleRef, Reflector } from '@nestjs/core';
import type { InstanceWrapper } from '@nestjs/core/injector/instance-wrapper';
import {
  Queue,
  Worker as BullWorker,
  type Job,
  type RedisOptions as BullRedisOptions,
} from 'bullmq';
import type { Redis, RedisOptions } from 'ioredis';

import {
  DEFAULT_PRODUCER_COMMAND_TIMEOUT_MS,
  closeRedisClient,
  createProducerConnection,
  describeConnection,
  resolveConnection,
  workerConnectionOptions,
  type RedisCloseOutcome,
} from './connections';
import {
  SWEEP_METADATA,
  WORKER_METADATA,
  type SweepContext,
  type SweepMetadata,
} from './decorators';
import { now } from './clock';
import { toMilliseconds } from './duration';
import { JobHost, bindHost } from './job-host';
import { JobQueueImpl, type JobQueue } from './job-queue';
import { handBack, recordFailure, runJob } from './job-runner';
import { JOBS_OPTIONS, type JobsModuleOptions } from './jobs.options';
import {
  assertName,
  defineQueue,
  isPaceFactory,
  resolveTimeout,
  toLimiter,
  MAX_JOB_TIMEOUT,
  type JobMap,
  type Pace,
  type QueueDefinition,
} from './policy';
import { redactRedisUrl } from './redis-url';
import { toRepeatOptions } from './sweep-schedule';
import { JobTimeoutError, bound, isShutdownAbort } from './timeouts';

/**
 * The process-wide part of the package: the producer connection, one
 * `JobQueue` per queue name, the workers and the sweep schedulers.
 *
 * Workers and schedulers start in `onApplicationBootstrap`, after every
 * provider exists, so a pace read from `ConfigService` is available and no
 * job runs against a half-built app. Stopping is split in two on purpose:
 * `drain()` stops taking work and waits (bounded) for running jobs, and
 * `close()` then closes the queues and the producer connection. The graceful
 * shutdown helper calls `drain()` BEFORE `app.close()`, so a job never runs
 * against a database client another module already closed.
 *
 * Nothing holds a worker slot forever: every attempt and every sweep tick is
 * bounded by its timeout, and at the drain timeout the running ones are
 * aborted and handed back to the queue. Sweeps get a slot each, so one slow
 * sweep never delays the others. Failures are counted and reported from the
 * worker's `failed` event, after BullMQ stored them, so a final failure
 * reaches the error reporter and `onFinalFailure` exactly once, whether
 * `handle()` threw or BullMQ failed a job that stalled too often.
 */

/** The default time `drain()` waits for running jobs before it aborts and hands them back. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;

/** The default name of the queue that carries sweep ticks. */
export const DEFAULT_SWEEPS_QUEUE = 'jobs-sweeps';

/** ioredis statuses that mean the producer has lost Redis. */
const DOWN_STATUSES = new Set(['reconnecting', 'close', 'end']);

/** How long boot waits for the sweep schedulers before it moves on. */
const SCHEDULE_AT_BOOT_TIMEOUT_MS = 5_000;

/** How long one Redis QUIT may take at shutdown. */
const QUIT_TIMEOUT_MS = 2_000;

/** How long closing the queues may take, all of them together, at shutdown. */
const QUEUE_CLOSE_TIMEOUT_MS = 2_000;

/** The default timeout of one sweep tick. */
export const DEFAULT_SWEEP_TIMEOUT = '15m';

/**
 * How long aborted jobs get to be handed back at the drain timeout before the
 * worker is closed by force. Above the hand-back's own bound, so a hand-back
 * that reaches Redis finishes first.
 */
const HAND_BACK_GRACE_MS = 2_000;

/**
 * The least time `drain()` gives failure records still running when the last
 * worker closed (the error report and `onFinalFailure` of a job that failed
 * in the drain window). They get whatever is left of the drain timeout, and
 * at least this.
 */
const FAILURE_RECORD_GRACE_MS = 1_000;

/** What `drain()` reports. */
export interface DrainResult {
  /** Queues whose worker finished its running jobs in time. */
  readonly drained: readonly string[];
  /**
   * Queues whose worker still had jobs running at the drain timeout. Those
   * jobs were aborted (their `signal` fired) and handed back to the queue
   * without spending an attempt; one whose hand-back failed returns as stalled.
   */
  readonly abandoned: readonly string[];
}

interface DiscoveredSweep {
  readonly metadata: SweepMetadata;
  readonly run: (context: SweepContext) => Promise<unknown>;
  readonly owner: string;
}

interface WorkerSettings {
  readonly concurrency: number;
  readonly limiter?: { max: number; duration: number } | undefined;
  /** Called after BullMQ moved a job to the failed or retry set. */
  readonly onFailed?: (job: Job, error: Error) => Promise<void>;
}

type Processor = (
  job: Job,
  token: string | undefined,
  signal: AbortSignal | undefined,
) => Promise<unknown>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What an app may use of the runtime: `app.get(JobsRuntime)` or constructor
 * injection. It is the DI token and the public shape in one; the
 * implementation (`JobsRuntimeImpl`) is internal, so its other members can
 * change without a breaking release.
 */
export abstract class JobsRuntime {
  /** The `JobQueue` of `definition`, created on first use. One policy per queue name. */
  abstract queue<Jobs extends object>(definition: QueueDefinition<Jobs>): JobQueue<Jobs>;

  /**
   * Stops every worker from taking new jobs and waits up to `timeoutMs` for the
   * running ones; the rest are aborted and handed back to the queue without
   * spending an attempt. Idempotent.
   */
  abstract drain(timeoutMs?: number): Promise<DrainResult>;

  /** Resolves once the sweep schedulers are in Redis and stale ones are removed. */
  abstract whenSweepsScheduled(): Promise<void>;

  /** The sweeps scheduled at boot, by name. */
  abstract get scheduledSweeps(): readonly string[];
}

@Injectable()
export class JobsRuntimeImpl
  extends JobsRuntime
  implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger('Jobs');
  private readonly baseConnection: RedisOptions;
  private readonly producer: Redis;
  private readonly commandTimeoutMs: number;
  private readonly queues = new Map<string, JobQueue<object>>();
  private readonly workers = new Map<string, BullWorker>();
  private readonly limiterMax = new Map<string, number>();
  private sweepNames: readonly string[] = [];
  private draining: Promise<DrainResult> | undefined;
  private closing: Promise<void> | undefined;
  private connectionDown = false;
  private sweepsScheduled: Promise<void> = Promise.resolve();
  private readonly runningSweeps = new Set<string>();
  private readonly sweepTimeouts = new Map<string, number>();
  /** Failure records in flight (started from `failed` events), with what they record. */
  private readonly pendingRecords = new Map<Promise<void>, { queue: string; jobId: string }>();

  constructor(
    @Inject(JOBS_OPTIONS) private readonly options: JobsModuleOptions,
    // Every dependency is named with @Inject: the build does not emit decorator
    // metadata, so nothing here may rely on the parameter types.
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(MetadataScanner) private readonly scanner: MetadataScanner,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
  ) {
    super();

    this.baseConnection = resolveConnection(options.redisUrl, options.connection);

    if (options.connection?.tls?.rejectUnauthorized === false) {
      this.logger.warn(
        'connection.tls.rejectUnauthorized is false: the Redis server certificate is not checked',
      );
    }

    this.commandTimeoutMs =
      options.producer?.commandTimeoutMs ?? DEFAULT_PRODUCER_COMMAND_TIMEOUT_MS;

    this.producer = createProducerConnection(this.baseConnection, this.commandTimeoutMs);

    // One line per outage, not one per reconnect attempt.
    this.producer.on('error', (error: Error) => {
      if (this.connectionDown) return;

      this.connectionDown = true;

      this.logger.warn('Producer connection to Redis lost; enqueues fail until it is back', {
        redis: redactRedisUrl(options.redisUrl),
        connection: describeConnection(this.baseConnection),
        error: error.message,
      });
    });

    this.producer.on('ready', () => {
      if (!this.connectionDown) return;

      this.connectionDown = false;
      this.logger.log('Producer connection to Redis is back');
    });
  }

  /** The shared producer client. Exposed for health checks; never send blocking commands on it. */
  get producerConnection(): Redis {
    return this.producer;
  }

  /** The `JobQueue` of `definition`, created on first use. One policy per queue name. */
  queue<Jobs extends object>(definition: QueueDefinition<Jobs>): JobQueue<Jobs> {
    const existing = this.queues.get(definition.name);

    if (existing !== undefined) {
      if (existing.definition !== definition) {
        throw new Error(
          `queue "${definition.name}" is defined twice; export one defineQueue() and import it everywhere.`,
        );
      }

      return existing as JobQueue<Jobs>;
    }

    const bull = new Queue(definition.name, {
      connection: this.producer,
      defaultJobOptions: definition.policy.jobOptions,
      ...(this.options.prefix !== undefined ? { prefix: this.options.prefix } : {}),
    });

    bull.on('error', (error: Error) => {
      this.logger.warn('Queue error', { queue: definition.name, error: error.message });
    });

    const queue = new JobQueueImpl(definition, bull, {
      context: this.options.context,
      tracing: this.options.telemetry?.tracing,
      limiterMax: () => this.limiterMax.get(definition.name) ?? 1,
      // Down means an outage is known; a first connect still in progress is
      // left to the timer, so an enqueue right after boot is not refused.
      isConnected: () => !DOWN_STATUSES.has(this.producer.status),
      timeoutMs: this.commandTimeoutMs,
    });

    this.queues.set(definition.name, queue);

    return queue;
  }

  async onApplicationBootstrap(): Promise<void> {
    const runWorkers = this.options.workers ?? true;

    try {
      if (runWorkers) {
        for (const wrapper of this.discovery.getProviders()) this.startWorkerFor(wrapper);
      }

      await this.scheduleSweeps(runWorkers);
    } catch (error) {
      // A configuration error (a bad cron pattern, a duplicate sweep) fails the
      // boot; the workers and connections it already opened must not outlive it.
      // A close() that fails is logged, never allowed to replace that error.
      await this.close().catch((closeError: unknown) => {
        this.logger.warn('Closing after a failed boot also failed', {
          error: errorMessage(closeError),
        });
      });

      throw error;
    }
  }

  /** Nest's own shutdown hooks, for apps that do not use the shutdown helper. */
  async onModuleDestroy(): Promise<void> {
    await this.drain();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }

  /**
   * Stops every worker from taking new jobs and waits up to `timeoutMs` for the
   * running ones. Jobs still running after that are aborted (their `signal`
   * fires with a `JobShutdownError`) and handed back to the queue without
   * spending an attempt, and the worker is closed by force after a short
   * grace. A job whose hand-back fails (lock gone, Redis unreachable) returns
   * through the stalled check. Once every worker is closed it waits for the
   * failure records still running (the error report and `onFinalFailure` of
   * a job that failed in the drain window), for what is left of `timeoutMs`
   * and at least `FAILURE_RECORD_GRACE_MS`, and logs the ones that did not
   * finish. Resolves within `timeoutMs` plus those two graces, even with
   * Redis gone. Idempotent.
   */
  drain(timeoutMs?: number): Promise<DrainResult> {
    this.draining ??= this.drainWorkers(
      timeoutMs ?? this.options.shutdown?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
    );

    return this.draining;
  }

  /** Drains, then closes every queue and the producer connection, in that order. Idempotent. */
  close(): Promise<void> {
    this.closing ??= this.closeAll();

    return this.closing;
  }

  private async drainWorkers(timeoutMs: number): Promise<DrainResult> {
    const deadline = now().getTime() + timeoutMs;

    const outcomes = await Promise.all(
      [...this.workers].map(async ([name, worker]) => {
        let timer: NodeJS.Timeout | undefined;

        const timedOut = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
          timer.unref();
        });

        // pause() stops fetching and resolves when the running jobs finish.
        const finished = worker.pause().then(
          () => 'drained' as const,
          () => 'drained' as const,
        );

        const outcome = await Promise.race([finished, timedOut]);

        clearTimeout(timer);

        if (outcome === 'timeout') await this.abortRunning(name, worker, finished);
        else await worker.close();

        return [name, outcome] as const;
      }),
    );

    // Every worker is closed, so no new failure records start. A job that
    // failed in the drain window may still be reporting; let it finish.
    await this.awaitRecords(Math.max(deadline - now().getTime(), FAILURE_RECORD_GRACE_MS));

    const result: DrainResult = {
      drained: outcomes.filter(([, outcome]) => outcome === 'drained').map(([name]) => name),
      abandoned: outcomes.filter(([, outcome]) => outcome === 'timeout').map(([name]) => name),
    };

    if (result.abandoned.length > 0) {
      this.logger.warn('Drain timeout reached; running jobs were aborted and handed back', {
        ...result,
      });
    } else if (result.drained.length > 0) {
      this.logger.log('Workers drained', { ...result });
    }

    return result;
  }

  /**
   * Aborts the jobs a worker is still running (their signal fires with a
   * `JobShutdownError`), waits up to `HAND_BACK_GRACE_MS` for them to be
   * handed back (each hand-back is bounded on its own), then closes the
   * worker by force. Only the forced close is ever called here: BullMQ keeps
   * the first `close()` it was given, so a plain close that hangs on an
   * unreachable Redis could never be upgraded to a forced one.
   */
  private async abortRunning(
    name: string,
    worker: BullWorker,
    finished: Promise<unknown>,
  ): Promise<void> {
    worker.cancelAllJobs('shutdown');

    let timer: NodeJS.Timeout | undefined;

    const grace = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), HAND_BACK_GRACE_MS);
      timer.unref();
    });

    const outcome = await Promise.race([finished.then(() => 'settled' as const), grace]);

    clearTimeout(timer);

    if (outcome === 'timeout') {
      this.logger.warn('Aborted jobs did not settle in time; closing the worker by force', {
        queue: name,
      });
    }

    await worker.close(true);
  }

  /**
   * Waits up to `limitMs` for the failure records still in flight, and names
   * the ones that did not finish: the process is about to exit, so their
   * report or `onFinalFailure` may never complete.
   */
  private async awaitRecords(limitMs: number): Promise<void> {
    if (this.pendingRecords.size === 0) return;

    let timer: NodeJS.Timeout | undefined;

    const limit = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), limitMs);
      timer.unref();
    });

    const outcome = await Promise.race([
      Promise.allSettled([...this.pendingRecords.keys()]).then(() => 'settled' as const),
      limit,
    ]);

    clearTimeout(timer);

    if (outcome === 'timeout') {
      this.logger.warn('Failure records still running at the drain limit; they may not finish', {
        pending: [...this.pendingRecords.values()],
      });
    }
  }

  /**
   * Closes every queue, all of them within `QUEUE_CLOSE_TIMEOUT_MS`. A queue
   * whose Redis stopped answering would otherwise hold its close until the
   * orchestrator's SIGKILL; past the bound the shutdown moves on and the
   * producer connection is dropped by the QUIT step.
   */
  private async closeQueues(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;

    const limit = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), QUEUE_CLOSE_TIMEOUT_MS);
      timer.unref();
    });

    const closed = Promise.all(
      [...this.queues.values()].map((queue) =>
        queue.bull.close().catch((error: unknown) => {
          this.logger.warn('Queue close failed', { queue: queue.name, error: errorMessage(error) });
        }),
      ),
    ).then(() => 'closed' as const);

    const outcome = await Promise.race([closed, limit]);

    clearTimeout(timer);

    if (outcome === 'timeout') {
      this.logger.warn('Queues did not close in time; moving on', {
        queues: [...this.queues.keys()],
      });
    }
  }

  private async closeAll(): Promise<void> {
    await this.drain();

    await this.closeQueues();

    const outcome: RedisCloseOutcome = await closeRedisClient(this.producer, QUIT_TIMEOUT_MS);

    this.logger.log('Jobs connections closed', { producer: outcome });
  }

  private resolveLimiter(
    definition: QueueDefinition<object>,
  ): { max: number; duration: number } | undefined {
    const pace = definition.policy.pace;

    if (pace === undefined) return undefined;

    let resolved: Pace;

    if (!isPaceFactory(pace)) {
      resolved = pace;
    } else {
      const dependencies: unknown[] = pace.inject.map((token) =>
        this.moduleRef.get<unknown>(token, { strict: false }),
      );

      resolved = pace.useFactory(...(dependencies as never[]));
    }

    const limiter = toLimiter(resolved, definition.name);

    this.limiterMax.set(definition.name, limiter.max);

    return limiter;
  }

  private startWorkerFor(wrapper: InstanceWrapper): void {
    const metatype: unknown = wrapper.metatype;
    const instance: unknown = wrapper.instance;

    if (typeof metatype !== 'function') return;

    const definition = this.reflector.get<QueueDefinition<object> | undefined>(
      WORKER_METADATA,
      metatype,
    );

    if (definition === undefined) return;

    if (!wrapper.isDependencyTreeStatic() || !(instance instanceof JobHost)) {
      throw new Error(
        `@Worker class ${metatype.name} must extend JobHost and be a singleton (no request scope).`,
      );
    }

    if (this.workers.has(definition.name)) {
      throw new Error(`queue "${definition.name}" has two @Worker classes; give it one.`);
    }

    const queue = this.queue(definition);
    const limiter = this.resolveLimiter(definition);
    const host = instance as JobHost;

    bindHost(host, { pauseFor: (ms) => queue.pauseFor(ms) });

    const deps = {
      telemetry: this.options.telemetry ?? {},
      context: this.options.context,
      logger: new Logger(metatype.name),
      timeoutMs: definition.policy.timeoutMs,
    };

    this.startWorker(
      definition.name,
      (job, token, signal) => runJob(host, job, deps, { token, signal }),
      {
        concurrency: definition.policy.concurrency,
        limiter,
        onFailed: (job, error) => recordFailure(host, job, error, deps),
      },
    );
  }

  private startWorker(name: string, processor: Processor, settings: WorkerSettings): void {
    // BullMQ creates the per-job AbortController only for a processor that
    // declares three parameters, so the arity here is load-bearing.
    const process = (job: Job, token?: string, signal?: AbortSignal): Promise<unknown> =>
      processor(job, token, signal);

    const worker = new BullWorker(name, process, {
      // ioredis and BullMQ describe the same options with slightly different
      // types (BullMQ's retryStrategy return type); the values are ioredis's.
      connection: workerConnectionOptions(this.baseConnection) as BullRedisOptions,
      concurrency: settings.concurrency,
      ...(settings.limiter !== undefined ? { limiter: settings.limiter } : {}),
      ...(this.options.prefix !== undefined ? { prefix: this.options.prefix } : {}),
    });

    // A Worker emits 'error' for connection trouble; an EventEmitter with no
    // listener for 'error' throws it and takes the process down.
    worker.on('error', (error: Error) => {
      this.logger.warn('Worker error', { queue: name, error: error.message });
    });

    const { onFailed } = settings;

    if (onFailed !== undefined) {
      worker.on('failed', (job: Job | undefined, error: Error) => {
        if (job === undefined) return;

        const record: Promise<void> = onFailed(job, error)
          .catch((hookError: unknown) => {
            this.logger.warn('Recording a failed job threw; ignored', {
              queue: name,
              jobId: job.id,
              error: errorMessage(hookError),
            });
          })
          .finally(() => this.pendingRecords.delete(record));

        // Tracked so drain() can wait for it: the process exits right after.
        this.pendingRecords.set(record, { queue: name, jobId: job.id ?? 'unknown' });
      });
    }

    worker.on('stalled', (jobId: string) => {
      this.recordStall(name, jobId).catch((metricError: unknown) => {
        this.logger.warn('Recording a stalled job threw; ignored', {
          queue: name,
          jobId,
          error: errorMessage(metricError),
        });
      });
    });

    this.workers.set(name, worker);
  }

  /**
   * A job of this queue was found stalled (its worker died or lost the lock)
   * and put back. Logged and counted here; past `maxStalledCount` the next
   * fetch fails it and the `failed` event records it as final.
   */
  private async recordStall(queue: string, jobId: string): Promise<void> {
    let job = 'unknown';

    try {
      job = (await this.queues.get(queue)?.bull.getJob(jobId))?.name ?? job;
    } catch {
      // The name is only a label; the stall is still worth recording.
    }

    this.logger.warn('Job stalled (its worker died or lost the lock); BullMQ put it back', {
      queue,
      job,
      jobId,
    });

    this.options.telemetry?.metrics?.jobStalled?.({ queue, job });
  }

  /**
   * Records one failed sweep tick BullMQ has stored, from the sweep worker's
   * `failed` event: the metric, the log line, the error report and
   * `sweeps.onError`, each exactly once. A tick that failed after losing its
   * lock is never stored, so it is not recorded here; the stalled check runs
   * it again. BullMQ never fails a scheduler's tick for stalling, so the
   * reason is the timeout or the error the tick threw.
   */
  private async recordSweepFailure(job: Job, error: Error): Promise<void> {
    const sweep = job.name;
    const jobId = job.id ?? 'unknown';
    const reason = error instanceof JobTimeoutError ? 'timeout' : 'error';
    const { metrics, errors } = this.options.telemetry ?? {};

    const guard = async (hook: string, fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (hookError) {
        this.logger.warn('Sweep error hook threw; ignored', {
          sweep,
          hook,
          error: errorMessage(hookError),
        });
      }
    };

    await guard('JobsMetrics.sweepFailed', () => metrics?.sweepFailed?.(sweep, reason));

    this.logger.error('Sweep failed; the next tick runs as scheduled', {
      sweep,
      jobId,
      reason,
      error: error.message,
    });

    await guard('ErrorReporter.report', () =>
      errors?.report(error, { kind: 'sweep', sweep, jobId }),
    );

    await guard('sweeps.onError', () => this.options.sweeps?.onError?.(sweep, error));
  }

  private discoverSweeps(): DiscoveredSweep[] {
    const found: DiscoveredSweep[] = [];

    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;

      if (instance === null || typeof instance !== 'object') continue;

      const prototype: unknown = Object.getPrototypeOf(instance);

      if (prototype === null || typeof prototype !== 'object') continue;

      for (const method of this.scanner.getAllMethodNames(prototype)) {
        const target: unknown = (instance as Record<string, unknown>)[method];

        if (typeof target !== 'function') continue;

        const metadata = this.reflector.get<SweepMetadata | undefined>(
          SWEEP_METADATA,
          target as () => unknown,
        );

        if (metadata === undefined) continue;

        if (!wrapper.isDependencyTreeStatic()) {
          throw new Error(`@Sweep "${metadata.name}" is on a request-scoped provider.`);
        }

        const fn = target as (context: SweepContext) => unknown;

        found.push({
          metadata,
          run: (context) => Promise.resolve().then(() => fn.call(instance, context)),
          owner: `${instance.constructor.name}.${method}`,
        });
      }
    }

    return found;
  }

  /**
   * Upserts one BullMQ job scheduler per sweep and removes every other
   * scheduler on the sweeps queue.
   *
   * A job scheduler produces ONE job per tick, under an id derived from the
   * scheduler id and the tick's time, so however many replicas upsert it, one
   * worker runs each tick. The reconcile is what makes renames safe: a
   * scheduler keeps firing until it is removed, so a renamed or deleted sweep
   * whose old scheduler stayed in Redis would run (or fail as unknown) forever.
   * The sweeps queue belongs to this app alone for that reason.
   */
  private async scheduleSweeps(runWorkers: boolean): Promise<void> {
    const sweeps = this.discoverSweeps();
    const settings = this.options.sweeps ?? {};
    const queueName = settings.queue ?? DEFAULT_SWEEPS_QUEUE;
    const byName = new Map<string, DiscoveredSweep>();

    const defaultTimeout = settings.timeout ?? DEFAULT_SWEEP_TIMEOUT;

    for (const sweep of sweeps) {
      assertName(sweep.metadata.name, 'sweep name');
      toRepeatOptions(sweep.metadata.name, sweep.metadata.schedule);

      this.sweepTimeouts.set(
        sweep.metadata.name,
        resolveTimeout(
          sweep.metadata.options.timeout ?? defaultTimeout,
          `sweep "${sweep.metadata.name}" timeout`,
        ),
      );

      const other = byName.get(sweep.metadata.name);

      if (other !== undefined) {
        throw new Error(
          `sweep "${sweep.metadata.name}" is declared twice (${other.owner} and ${sweep.owner}).`,
        );
      }

      byName.set(sweep.metadata.name, sweep);
    }

    this.sweepNames = [...byName.keys()];

    if (sweeps.length === 0 && settings.reconcile === false) {
      this.sweepsScheduled = Promise.resolve();

      return;
    }

    // Each tick is bounded by its own sweep's timeout in runSweep; the
    // queue's timeout is only the ceiling. One slot per sweep by default.
    const definition: QueueDefinition<JobMap> = defineQueue<JobMap>(queueName, {
      attempts: 'once',
      timeout: MAX_JOB_TIMEOUT,
      keep: { completed: { age: '1d', count: 1_000 }, failed: { age: '14d', count: 1_000 } },
      concurrency: settings.concurrency ?? Math.max(byName.size, 1),
    });

    const queue = this.queue(definition);

    if (runWorkers && sweeps.length > 0) {
      this.startWorker(
        queueName,
        (job, token, signal) => this.runSweep(byName, job, token, signal),
        {
          concurrency: definition.policy.concurrency,
          onFailed: (job, error) => this.recordSweepFailure(job, error),
        },
      );
    }

    this.sweepsScheduled = this.applySchedulersUntilDone(queue, byName);

    // Wait for the schedulers at boot so a healthy start is deterministic, but
    // never hold the app hostage to Redis: past the bound they are applied in
    // the background as soon as Redis answers.
    let timer: NodeJS.Timeout | undefined;

    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SCHEDULE_AT_BOOT_TIMEOUT_MS);
      timer.unref();
    });

    const outcome = await Promise.race([this.sweepsScheduled.then(() => 'done' as const), bound]);

    clearTimeout(timer);

    if (outcome === 'timeout') {
      this.logger.warn('Redis did not answer at boot; sweeps will be scheduled once it does', {
        queue: queueName,
      });
    }
  }

  /** Upserts and reconciles, retrying with backoff until it works or the runtime closes. */
  private async applySchedulersUntilDone(
    queue: JobQueue<JobMap>,
    sweeps: ReadonlyMap<string, DiscoveredSweep>,
  ): Promise<void> {
    for (let attempt = 0; this.closing === undefined; attempt += 1) {
      try {
        await this.applySchedulers(queue, sweeps);

        return;
      } catch (error) {
        if (this.closing !== undefined) return;

        const waitMs = Math.min(1_000 * 2 ** attempt, 30_000);

        this.logger.warn('Scheduling sweeps failed; retrying', {
          queue: queue.name,
          retryInMs: waitMs,
          error: errorMessage(error),
        });

        await new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref());
      }
    }
  }

  private async applySchedulers(
    queue: JobQueue<JobMap>,
    sweeps: ReadonlyMap<string, DiscoveredSweep>,
  ): Promise<void> {
    for (const sweep of sweeps.values()) {
      await queue.bull.upsertJobScheduler(
        sweep.metadata.name,
        toRepeatOptions(sweep.metadata.name, sweep.metadata.schedule),
        {
          name: sweep.metadata.name,
          data: {},
        },
      );
    }

    let removed: string[] = [];

    if (this.options.sweeps?.reconcile !== false) {
      const schedulers = await queue.bull.getJobSchedulers(0, -1);

      removed = schedulers.map((scheduler) => scheduler.key).filter((key) => !sweeps.has(key));

      for (const key of removed) await queue.bull.removeJobScheduler(key);
    }

    if (sweeps.size > 0 || removed.length > 0) {
      this.logger.log('Sweeps scheduled', { queue: queue.name, sweeps: this.sweepNames, removed });
    }
  }

  /** Resolves once the sweep schedulers are in Redis and stale ones are removed. */
  whenSweepsScheduled(): Promise<void> {
    return this.sweepsScheduled;
  }

  private async runSweep(
    sweeps: ReadonlyMap<string, DiscoveredSweep>,
    job: Job,
    token: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const sweep = sweeps.get(job.name);
    const jobId = job.id ?? 'unknown';

    if (sweep === undefined) {
      // A tick from a scheduler another version of the app still declares.
      this.logger.warn('Skipped a tick of a sweep this app does not declare', {
        sweep: job.name,
        jobId,
      });

      return { skipped: true };
    }

    const name = sweep.metadata.name;

    if (this.runningSweeps.has(name)) {
      // One sweep never takes two slots: its previous tick is still running
      // here, and this one would only repeat the same work behind it.
      this.logger.warn('Skipped a tick; the previous tick of this sweep is still running', {
        sweep: name,
        jobId,
      });

      return { skipped: 'overlap' };
    }

    const timeoutMs = this.sweepTimeouts.get(name) ?? toMilliseconds(DEFAULT_SWEEP_TIMEOUT, name);
    const { metrics, tracing } = this.options.telemetry ?? {};

    const deadline = bound({
      timeoutMs,
      onTimeout: () => new JobTimeoutError(`sweep "${name}"`, timeoutMs),
      cancel: signal,
      onLinger: (reason) =>
        this.logger.warn(
          'Sweep still running after its signal aborted; it may overlap the next tick. Pass ctx.signal on and keep the sweep idempotent',
          {
            sweep: name,
            jobId,
            owner: sweep.owner,
            abortedBy: reason instanceof Error ? reason.name : String(reason),
          },
        ),
    });

    const context: SweepContext = {
      name,
      scheduledAt: new Date(job.timestamp + (job.opts.delay ?? 0)),
      jobId,
      signal: deadline.signal,
    };

    const tick = async (): Promise<unknown> => {
      try {
        const result = await deadline.race(sweep.run(context));

        metrics?.sweepSucceeded?.(name, now());

        return result;
      } catch (error) {
        if (deadline.signal.aborted && isShutdownAbort(deadline.signal.reason)) {
          throw await handBack(job, token, this.logger, { sweep: name, jobId });
        }

        // Recorded by recordSweepFailure once BullMQ has stored it.
        throw error;
      }
    };

    this.runningSweeps.add(name);

    try {
      if (tracing === undefined) return await tick();

      return await tracing.runInSpan(`jobs.sweep ${name}`, { 'jobs.sweep': name }, {}, tick);
    } finally {
      deadline.dispose();
      this.runningSweeps.delete(name);
    }
  }

  /** The sweeps scheduled at boot, by name. */
  get scheduledSweeps(): readonly string[] {
    return this.sweepNames;
  }
}
