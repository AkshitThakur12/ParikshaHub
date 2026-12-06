import { QUEUE_NAMES, closePools, closeQueues, closeRedis, logInfo } from '@parikshahub/shared';
import type { Worker } from 'bullmq';
import { startAdmitCardWorker } from './admit-card-worker';
import {
  startDeptWebhookWorker,
  startNotificationReconciler,
  startNotifyWorker,
} from './notify-worker';
import { startOutboxRelay } from './outbox-relay';
import { startScanWorker } from './scan-worker';
import { startScoringWorker } from './scoring-worker';

const mode = process.env.WORKER_MODE || 'all';
const workers: Worker[] = [];
const intervals: NodeJS.Timeout[] = [];

logInfo('worker-runner', `Booting worker mode=${mode}`);

if (mode === 'all' || mode === 'outbox-relay') {
  intervals.push(startOutboxRelay());
}
if (mode === 'all' || mode === 'admit-card-bulk') {
  workers.push(startAdmitCardWorker(QUEUE_NAMES.ADMIT_CARD_BULK));
}
if (mode === 'all' || mode === 'admit-card-priority') {
  workers.push(startAdmitCardWorker(QUEUE_NAMES.ADMIT_CARD_PRIORITY));
}
if (mode === 'all' || mode === 'scan') {
  workers.push(startScanWorker());
}
if (mode === 'all' || mode === 'scoring') {
  workers.push(startScoringWorker());
}
if (mode === 'all' || mode === 'notify') {
  workers.push(startNotifyWorker());
  workers.push(startDeptWebhookWorker());
}
if (mode === 'all' || mode === 'reconcile') {
  intervals.push(startNotificationReconciler());
}

async function shutdown() {
  for (const iv of intervals) clearInterval(iv);
  await Promise.all(workers.map((w) => w.close()));
  await closeQueues();
  await closeRedis();
  await closePools();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

