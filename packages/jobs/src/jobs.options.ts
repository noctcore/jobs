import type { InjectionToken, ModuleMetadata } from '@nestjs/common';

import type { RedisConnectionOptions } from './connections';
import type { Duration } from './duration';
import type { JobContextHook } from './job-context';
import type { JobsTelemetry } from './telemetry';

/** The DI token of the module options. */
export const JOBS_OPTIONS = Symbol('noctcore.jobs:options');

/** Options of `JobsModule.forRoot`. */
export interface JobsModuleOptions {
  /**
   * The full Redis URL: `redis://user:password@host:port/db`, or `rediss://`
   * for TLS. Every connection is built from all of it.
   */
  readonly redisUrl: string;
  /**
   * Connection settings a URL cannot carry, applied on top of `redisUrl`
   * (which stays the source of host, port, credentials and db): TLS with a
   * private CA, a client certificate or a server name. Sentinel and Cluster
   * are not supported and are refused at boot.
   */
  readonly connection?: RedisConnectionOptions;
  /** BullMQ's key prefix. Defaults to BullMQ's own (`bull`). */
  readonly prefix?: string;
  /**
   * Run workers and the sweep worker in this process. Defaults to true. Set it
   * false on replicas that only enqueue.
   */
  readonly workers?: boolean;
  readonly producer?: {
    /**
     * Bound on one Redis command and on one whole `add()`, in milliseconds.
     * Defaults to 3000. While an outage is known, `add()` refuses at once.
     */
    readonly commandTimeoutMs?: number;
  };
  readonly telemetry?: JobsTelemetry;
  /** Carries the app's request context (ids, tenant) from producer to worker. */
  readonly context?: JobContextHook;
  readonly sweeps?: {
    /** The queue that carries sweep ticks. Defaults to `jobs-sweeps`; one per app. */
    readonly queue?: string;
    /**
     * Sweep ticks one process runs at once. Defaults to the number of
     * declared sweeps, so each sweep has a slot of its own and a slow one
     * never delays the others. A tick of a sweep that is still running in
     * this process is skipped, so one sweep never takes two slots. A lower
     * value lets sweeps queue behind each other again.
     */
    readonly concurrency?: number;
    /**
     * How long one tick may run when the sweep sets no `timeout` of its own.
     * Defaults to 15 minutes; at most `MAX_JOB_TIMEOUT`.
     */
    readonly timeout?: Duration;
    /** Remove schedulers no sweep declares at boot. Defaults to true. */
    readonly reconcile?: boolean;
    /** Called after a sweep fails (after the metric and the error report). */
    readonly onError?: (sweep: string, error: unknown) => void | Promise<void>;
  };
  readonly shutdown?: {
    /**
     * How long draining waits for running jobs. Defaults to 15000 ms. With
     * Redis gone the rest of the shutdown needs up to 2 s to hand jobs back,
     * 1 s for failure records, 2 s to close the queues and 2 s to QUIT, so the
     * worst case is 22 s: inside the 25 s deadline of `installGracefulShutdown`
     * with 3 s to spare, and a 30 s container stop grace period. Keep that
     * sum below the deadline when you change it. Past
     * it, running jobs and sweeps are aborted (their `signal` fires with a
     * `JobShutdownError`) and handed back to the queue without spending an
     * attempt.
     */
    readonly drainTimeoutMs?: number;
  };
}

/** Options of `JobsModule.forRootAsync`. */
export interface JobsModuleAsyncOptions {
  readonly imports?: ModuleMetadata['imports'];
  readonly inject?: InjectionToken[];
  readonly useFactory: (...dependencies: never[]) => JobsModuleOptions | Promise<JobsModuleOptions>;
}
