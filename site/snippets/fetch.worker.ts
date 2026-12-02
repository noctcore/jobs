// fetch.worker.ts
import { JobHost, Worker, defineQueue, expo, type JobOf } from '@noctcore/jobs';

type WebhookJobs = { deliver: { url: string; body: string } };

export const webhooks = defineQueue<WebhookJobs>('webhooks', {
  attempts: 6,
  backoff: expo('10s'),
  timeout: '30s', // one attempt; the signal aborts past it
  keep: { completed: '1d', failed: '14d' },
  concurrency: 20,
});

@Worker(webhooks)
export class WebhookWorker extends JobHost<typeof webhooks> {
  async handle(job: JobOf<WebhookJobs>): Promise<void> {
    // The signal stops the request itself, not only the wait for it.
    const response = await fetch(job.data.url, {
      method: 'POST',
      body: job.data.body,
      signal: job.signal,
    });

    if (!response.ok) throw new Error(`receiver answered ${response.status}`);
  }
}
