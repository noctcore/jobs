import * as promClient from 'prom-client';
import { describe, expect, it } from 'vitest';

import { prometheusMetrics } from '../src/telemetry';

// The real prom-client module is passed without a cast: this file failing to
// type-check is how a drift between `PromClientLike` and prom-client shows up.
describe('prometheusMetrics against the real prom-client module', () => {
  it('accepts the module and records on a private registry', async () => {
    const registry = new promClient.Registry();
    const metrics = prometheusMetrics(promClient, { registers: [registry] });

    metrics.jobFailed?.({ queue: 'mail', job: 'welcome', final: true, reason: 'timeout' });
    metrics.jobStalled?.({ queue: 'mail', job: 'welcome' });
    metrics.sweepFailed?.('cleanup', 'error');

    const text = await registry.metrics();

    expect(text).toContain(
      'jobs_job_failures_total{queue="mail",job="welcome",final="true",reason="timeout"} 1',
    );

    expect(text).toContain('jobs_job_stalls_total{queue="mail",job="welcome"} 1');
    expect(text).toContain('jobs_sweep_failures_total{sweep="cleanup",reason="error"} 1');
  });

  it('registers on the global registry by default', async () => {
    const metrics = prometheusMetrics(promClient, { prefix: 'jobs_default_' });

    metrics.sweepFailed?.('cleanup', 'error');

    expect(await promClient.register.metrics()).toContain('jobs_default_sweep_failures_total');
  });
});
