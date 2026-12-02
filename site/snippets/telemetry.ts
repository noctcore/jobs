// telemetry.ts
import * as otel from '@opentelemetry/api';
import {
  openTelemetryTracing,
  prometheusMetrics,
  sentryReporter,
  type JobsTelemetry,
} from '@noctcore/jobs';
import * as Sentry from '@sentry/node';
import * as promClient from 'prom-client';

export const telemetry: JobsTelemetry = {
  // jobs_job_duration_seconds, jobs_job_failures_total, jobs_sweep_failures_total,
  // jobs_sweep_last_success_timestamp_seconds
  metrics: prometheusMetrics(promClient),
  tracing: openTelemetryTracing(otel),
  errors: sentryReporter(Sentry),
};

export async function flushTelemetry(): Promise<void> {
  await Sentry.flush(2_000);
}
