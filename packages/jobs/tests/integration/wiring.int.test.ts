import { Injectable, Module, type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterEach, expect, it } from 'vitest';

import {
  InjectQueue,
  JobHost,
  JobsModule,
  Worker,
  dedupe,
  defineQueue,
  queueToken,
  type JobOf,
  type JobQueue,
} from '../../src';
import { describeRedis, dropPrefix, redisUrl, uniquePrefix, waitFor } from '../support/redis';

/**
 * The README's main example wires the module with `forRootAsync` and a config
 * service, and enqueues from feature modules. Only `forRoot` was exercised.
 */

type MailJobs = { send: { to: string } };
type AuditJobs = { record: { what: string } };

const keep = { completed: '1h', failed: '7d' } as const;

const mail = defineQueue<MailJobs>('wiring-mail', {
  attempts: 'once',
  timeout: '30s',
  keep,
  concurrency: 1,
});

const audit = defineQueue<AuditJobs>('wiring-audit', {
  attempts: 'once',
  timeout: '30s',
  keep,
  concurrency: 1,
});

let app: INestApplicationContext | undefined;
let prefix = '';

afterEach(async () => {
  await app?.close();
  app = undefined;
  await dropPrefix(redisUrl(), prefix);
});

describeRedis('module wiring on a real Redis', () => {
  it('forRootAsync reads its options from an injected config service, in a module it imports', async () => {
    prefix = uniquePrefix();

    const handled: string[] = [];
    let configReads = 0;

    @Injectable()
    class ConfigService {
      get(key: 'redisUrl' | 'prefix'): string {
        configReads += 1;

        return key === 'redisUrl' ? redisUrl() : prefix;
      }
    }

    @Module({ providers: [ConfigService], exports: [ConfigService] })
    class ConfigModule {}

    @Worker(mail)
    class MailWorker extends JobHost<typeof mail> {
      async handle(job: JobOf<MailJobs>): Promise<void> {
        handled.push(job.data.to);
      }
    }

    @Module({
      imports: [
        JobsModule.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({
            redisUrl: config.get('redisUrl'),
            prefix: config.get('prefix'),
          }),
        }),
        JobsModule.forFeature([mail]),
      ],
      providers: [MailWorker],
    })
    class AppModule {}

    app = await NestFactory.createApplicationContext(AppModule, { logger: false });

    // The factory ran with the injected service, and the options it built are in use:
    // the job went through the prefix the service returned and reached the worker.
    expect(configReads).toBe(2);

    const queue = app.get<JobQueue<MailJobs>>(queueToken(mail), { strict: false });

    await queue.add('send', { to: 'a@example.test' }, { dedupe: dedupe.none() });
    await waitFor(() => handled.length === 1);
    expect(handled).toEqual(['a@example.test']);
  });

  it('forFeature in two modules gives each its own queue, both worked by one runtime', async () => {
    prefix = uniquePrefix();

    const handled: string[] = [];

    @Worker(mail)
    class MailWorker extends JobHost<typeof mail> {
      async handle(job: JobOf<MailJobs>): Promise<void> {
        handled.push(`mail:${job.data.to}`);
      }
    }

    @Worker(audit)
    class AuditWorker extends JobHost<typeof audit> {
      async handle(job: JobOf<AuditJobs>): Promise<void> {
        handled.push(`audit:${job.data.what}`);
      }
    }

    @Injectable()
    class MailService {
      constructor(@InjectQueue(mail) readonly queue: JobQueue<MailJobs>) {}
    }

    @Injectable()
    class AuditService {
      constructor(@InjectQueue(audit) readonly queue: JobQueue<AuditJobs>) {}
    }

    @Module({
      imports: [JobsModule.forFeature([mail])],
      providers: [MailService, MailWorker],
      exports: [MailService],
    })
    class MailModule {}

    @Module({
      imports: [JobsModule.forFeature([audit])],
      providers: [AuditService, AuditWorker],
      exports: [AuditService],
    })
    class AuditModule {}

    @Module({
      imports: [JobsModule.forRoot({ redisUrl: redisUrl(), prefix }), MailModule, AuditModule],
    })
    class AppModule {}

    app = await NestFactory.createApplicationContext(AppModule, { logger: false });

    const mailQueue = app.get(MailService).queue;
    const auditQueue = app.get(AuditService).queue;

    expect(mailQueue.name).toBe('wiring-mail');
    expect(auditQueue.name).toBe('wiring-audit');
    expect(mailQueue).not.toBe(auditQueue);

    await mailQueue.add('send', { to: 'x' }, { dedupe: dedupe.none() });
    await auditQueue.add('record', { what: 'y' }, { dedupe: dedupe.none() });
    await waitFor(() => handled.length === 2);
    expect([...handled].sort()).toEqual(['audit:y', 'mail:x']);
  });
});
