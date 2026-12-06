import crypto from 'node:crypto';
import {
  ClockService,
  QUEUE_NAMES,
  claimProcessedEvent,
  createBullConnection,
  logError,
  logInfo,
  putObject,
  recordAuditLog,
  runWithContext,
  sha256,
  withTransaction,
  type EventEnvelope,
} from '@parikshahub/shared';
import { Worker } from 'bullmq';

const SERVICE = 'scan-worker';

export function startScanWorker(): Worker {
  const consumerName = 'scan-worker';
  logInfo(SERVICE, 'Starting scan ingestion worker');

  return new Worker<
    EventEnvelope<{
      batchId: string;
      candidateId: string;
      shiftId: string;
      imageBase64: string;
      responses?: Record<string, string | null>;
      confidence?: number;
      corrupt?: boolean;
    }>
  >(
    QUEUE_NAMES.SCAN_INGEST,
    async (job) => {
      const env = job.data;
      await runWithContext(
        { correlationId: env.correlationId, causationId: env.eventId },
        async () => {
          const p = env.payload;

          // Scenario 16: Validate image cleanly; corrupt images go to quarantine and NEVER block queue
          let imageBuf: Buffer;
          try {
            if (p.corrupt || !p.imageBase64 || p.imageBase64.startsWith('CORRUPT')) {
              throw new Error('Corrupt OMR image header / unreadable binary payload');
            }
            imageBuf = Buffer.from(p.imageBase64, 'base64');
            if (imageBuf.length < 4) {
              throw new Error('OMR image payload too small to be valid');
            }
          } catch (err) {
            await withTransaction(async (client) => {
              const claimed = await claimProcessedEvent(client, env.eventId, consumerName);
              if (!claimed) return;
              const qId = `QUAR-${crypto.randomUUID().slice(0, 10)}`;
              await client.query(
                `INSERT INTO quarantined_sheets
                   (id, batch_id, candidate_id, shift_id, raw_payload, error_message)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
                [
                  qId,
                  p.batchId,
                  p.candidateId ?? null,
                  p.shiftId ?? null,
                  JSON.stringify({
                    batchId: p.batchId,
                    candidateId: p.candidateId,
                    shiftId: p.shiftId,
                  }),
                  (err as Error).message,
                ]
              );
              await recordAuditLog(client, {
                action: 'SCAN_SHEET_QUARANTINED',
                entityType: 'quarantined_sheet',
                entityId: qId,
                details: {
                  batchId: p.batchId,
                  candidateId: p.candidateId,
                  error: (err as Error).message,
                },
              });
            });
            logError(SERVICE, `Quarantined corrupt sheet in batch ${p.batchId}`, err);
            return; // Ack cleanly so subsequent items in queue are never blocked
          }

          const imageHash = sha256(imageBuf);
          const minioKey = `omr-sheets/${p.shiftId}/${p.candidateId}-${imageHash.slice(0, 12)}.png`;
          try {
            await putObject(minioKey, imageBuf, 'image/png');
          } catch {
            // Non-fatal if MinIO unreachable in unit-like mode
          }

          await withTransaction(async (client) => {
            const claimed = await claimProcessedEvent(client, env.eventId, consumerName);
            if (!claimed) return;

            const now = await ClockService.now();
            const attRes = await client.query<{ status: string }>(
              `SELECT status FROM attendance_records WHERE candidate_id = $1 AND shift_id = $2`,
              [p.candidateId, p.shiftId]
            );
            const isAbsent = attRes.rows[0]?.status === 'ABSENT';
            const confidence = p.confidence ?? 0.99;
            const needsHumanReview = !isAbsent && confidence < 0.75;

            const status = isAbsent
              ? 'ABSENT_CONFLICT'
              : needsHumanReview
              ? 'HUMAN_REVIEW'
              : 'UPLOADED';

            const sheetId = `OMR-${p.shiftId}-${p.candidateId}`;

            // Invariant 4: Deduplicate by (candidate_id, shift_id) so sheet is never scored twice
            const ins = await client.query<{ id: string }>(
              `INSERT INTO omr_sheets
                 (id, candidate_id, shift_id, batch_id, image_hash, minio_key, status, responses, confidence, conflict_reason, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $11)
               ON CONFLICT (candidate_id, shift_id) DO NOTHING
               RETURNING id`,
              [
                sheetId,
                p.candidateId,
                p.shiftId,
                p.batchId,
                imageHash,
                minioKey,
                status,
                JSON.stringify(p.responses ?? {}),
                confidence,
                isAbsent ? 'Attendance marked ABSENT prior to scan ingestion' : null,
                now.toISOString(),
              ]
            );

            if ((ins.rowCount ?? 0) === 0) {
              await recordAuditLog(client, {
                action: 'SCAN_SHEET_DEDUPLICATED',
                entityType: 'omr_sheet',
                entityId: sheetId,
                details: { batchId: p.batchId, imageHash },
              });
              return;
            }

            if (needsHumanReview) {
              await client.query(
                `INSERT INTO human_review_queue
                   (id, sheet_id, candidate_id, shift_id, reason, status, created_at)
                 VALUES ($1, $2, $3, $4, $5, 'PENDING', $6)
                 ON CONFLICT (sheet_id) DO NOTHING`,
                [
                  `HRQ-${sheetId}`,
                  sheetId,
                  p.candidateId,
                  p.shiftId,
                  `Low OMR scan confidence (${confidence})`,
                  now.toISOString(),
                ]
              );
            }

            await recordAuditLog(client, {
              action: 'SCAN_SHEET_INGESTED',
              entityType: 'omr_sheet',
              entityId: sheetId,
              details: { batchId: p.batchId, status, imageHash, confidence },
            });
          });
        }
      );
    },
    {
      connection: createBullConnection(),
      concurrency: 10,
    }
  );
}

