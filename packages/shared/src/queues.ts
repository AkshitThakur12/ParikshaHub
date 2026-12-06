import { Queue, type JobsOptions } from 'bullmq';
import { getContext } from './correlation';
import { createBullConnection } from './redis';

export const QUEUE_NAMES = {
  DOMAIN_EVENTS: 'domain-events',
  ADMIT_CARD_BULK: 'admit-card-bulk',
  ADMIT_CARD_PRIORITY: 'admit-card-priority',
  SCAN_INGEST: 'scan-ingest',
  SCORING_JOBS: 'scoring-jobs',
  NOTIFY_JOBS: 'notify-jobs',
  DEPT_WEBHOOK_JOBS: 'dept-webhook-jobs',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

const queueCache = new Map<string, Queue>();

export function getQueue(name: QueueName): Queue {
  let q = queueCache.get(name);
  if (!q) {
    q = new Queue(name, {
      connection: createBullConnection(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: { count: 2000 },
        removeOnFail: false,
      },
    });
    queueCache.set(name, q);
  }
  return q;
}

export async function enqueueJob<T extends Record<string, unknown>>(
  queueName: QueueName,
  jobName: string,
  data: T,
  opts: JobsOptions = {}
) {
  const ctx = getContext();
  const payload = {
    ...data,
    _meta: {
      correlationId: (data._meta as { correlationId?: string } | undefined)?.correlationId ?? ctx.correlationId,
      causationId: (data._meta as { causationId?: string } | undefined)?.causationId ?? ctx.causationId,
    },
  };
  return getQueue(queueName).add(jobName, payload, opts);
}

export async function closeQueues(): Promise<void> {
  await Promise.all(Array.from(queueCache.values()).map((q) => q.close()));
  queueCache.clear();
}

