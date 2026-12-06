import {
  ClockService,
  QUEUE_NAMES,
  claimProcessedEvent,
  createBullConnection,
  getObjectBuffer,
  logInfo,
  objectExists,
  putObject,
  recordAuditLog,
  runWithContext,
  signQrToken,
  withTransaction,
  type EventEnvelope,
  type QueueName,
} from '@parikshahub/shared';
import { Worker } from 'bullmq';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

const SERVICE = 'admit-card-worker';

async function generateAdmitCardPdf(params: {
  admitCardId: string;
  candidateId: string;
  candidateName: string;
  dob: string;
  centreId: string;
  centreName: string;
  shiftId: string;
  shiftCode: string;
  examDate: string;
  startTime: string;
  endTime: string;
  seatNumber: number;
  isGroundFloor: boolean;
  isScribe: boolean;
  cardVersion: number;
  qrToken: string;
  photoBuf: Buffer | null;
}): Promise<Buffer> {
  const qrDataUrl = await QRCode.toDataURL(params.qrToken);
  const qrBuf = Buffer.from(qrDataUrl.split(',')[1], 'base64');

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(20).text('PARIKSHAHUB - OFFICIAL ADMIT CARD', { align: 'center' });
    doc.moveDown(0.5);
    doc
      .fontSize(11)
      .text(`Card ID: ${params.admitCardId} | Version: v${params.cardVersion}`, {
        align: 'center',
      });
    doc.moveDown(1);

    doc.fontSize(12);
    doc.text(`Candidate ID: ${params.candidateId}`);
    doc.text(`Name: ${params.candidateName}`);
    doc.text(`Date of Birth: ${params.dob}`);
    doc.moveDown(0.5);
    doc.text(`Exam Centre: ${params.centreName} (${params.centreId})`);
    doc.text(`Shift: ${params.shiftCode} (${params.shiftId})`);
    doc.text(`Date & Time: ${params.examDate} | ${params.startTime} - ${params.endTime}`);
    doc.text(
      `Seat Number: ${params.seatNumber} | Ground Floor: ${params.isGroundFloor ? 'YES' : 'NO'} | Scribe: ${params.isScribe ? 'YES' : 'NO'}`
    );

    if (params.photoBuf) {
      try {
        doc.image(params.photoBuf, 420, 120, { width: 90, height: 90 });
      } catch {
        // Ignore malformed optional photo in PDF layout
      }
    }

    doc.image(qrBuf, 420, 230, { width: 110, height: 110 });
    doc.fontSize(8).text('Scan QR at exam gate for live status verification', 390, 345);

    doc.end();
  });
}

export function startAdmitCardWorker(queueName: QueueName): Worker {
  const consumerName = `admit-card-worker:${queueName}`;
  logInfo(SERVICE, `Starting worker on queue ${queueName}`);

  return new Worker<EventEnvelope<{
    admitCardId: string;
    candidateId: string;
    allocationId: string;
    cardVersion: number;
  }>>(
    queueName,
    async (job) => {
      const env = job.data;
      await runWithContext(
        { correlationId: env.correlationId, causationId: env.eventId },
        async () => {
          const { admitCardId, candidateId, allocationId, cardVersion } = env.payload;

          const cardInfo = await withTransaction(async (client) => {
            const alreadyProcessed = await client.query(
              `SELECT 1 FROM processed_events WHERE event_id = $1 AND consumer_name = $2`,
              [env.eventId, consumerName]
            );
            if ((alreadyProcessed.rowCount ?? 0) > 0) return null;

            const res = await client.query<{
              status: string;
              minio_key: string;
              name: string;
              date_of_birth: Date | string;
              photo_key: string | null;
              centre_id: string;
              centre_name: string;
              shift_id: string;
              shift_code: string;
              exam_date: Date | string;
              start_time: string;
              end_time: string;
              seat_number: number;
              is_ground_floor: boolean;
              is_scribe: boolean;
            }>(
              `SELECT ac.status, ac.minio_key, u.name, u.date_of_birth, u.photo_key,
                      sa.centre_id, c.name AS centre_name, sa.shift_id, s.shift_code,
                      s.exam_date, s.start_time, s.end_time, sa.seat_number,
                      sa.is_ground_floor, sa.is_scribe
               FROM admit_cards ac
               JOIN users u ON u.id = ac.candidate_id
               JOIN seat_allocations sa ON sa.id = ac.allocation_id
               JOIN centres c ON c.id = sa.centre_id
               JOIN shifts s ON s.id = sa.shift_id
               WHERE ac.id = $1
               FOR UPDATE OF ac`,
              [admitCardId]
            );

            if ((res.rowCount ?? 0) === 0) return null;
            const row = res.rows[0];
            if (row.status === 'SUPERSEDED' || row.status === 'REVOKED' || row.status === 'READY') {
              return null;
            }

            await client.query(
              `UPDATE admit_cards SET status = 'GENERATING', updated_at = NOW() WHERE id = $1`,
              [admitCardId]
            );
            return row;
          });

          if (!cardInfo) return;

          // Load photo from MinIO if present
          let photoBuf: Buffer | null = null;
          if (cardInfo.photo_key) {
            try {
              photoBuf = await getObjectBuffer(cardInfo.photo_key);
            } catch {
              photoBuf = null;
            }
          }

          const qrToken = signQrToken({
            admitCardId,
            candidateId,
            cardVersion,
            shiftId: cardInfo.shift_id,
            centreId: cardInfo.centre_id,
          });

          // Deterministic MinIO upload (safe on worker crash + retry!)
          const alreadyInMinio = await objectExists(cardInfo.minio_key);
          if (!alreadyInMinio) {
            const pdf = await generateAdmitCardPdf({
              admitCardId,
              candidateId,
              candidateName: cardInfo.name,
              dob:
                cardInfo.date_of_birth instanceof Date
                  ? cardInfo.date_of_birth.toISOString().slice(0, 10)
                  : String(cardInfo.date_of_birth).slice(0, 10),
              centreId: cardInfo.centre_id,
              centreName: cardInfo.centre_name,
              shiftId: cardInfo.shift_id,
              shiftCode: cardInfo.shift_code,
              examDate:
                cardInfo.exam_date instanceof Date
                  ? cardInfo.exam_date.toISOString().slice(0, 10)
                  : String(cardInfo.exam_date).slice(0, 10),
              startTime: cardInfo.start_time,
              endTime: cardInfo.end_time,
              seatNumber: cardInfo.seat_number,
              isGroundFloor: cardInfo.is_ground_floor,
              isScribe: cardInfo.is_scribe,
              cardVersion,
              qrToken,
              photoBuf,
            });
            await putObject(cardInfo.minio_key, pdf, 'application/pdf');
          }

          await withTransaction(async (client) => {
            const claimed = await claimProcessedEvent(client, env.eventId, consumerName);
            if (!claimed) return;

            const now = await ClockService.now();
            // Atomic guard: never overwrite SUPERSEDED or REVOKED
            await client.query(
              `UPDATE admit_cards
               SET status = 'READY', qr_token = $2, updated_at = $3
               WHERE id = $1 AND status IN ('QUEUED', 'GENERATING')`,
              [admitCardId, qrToken, now.toISOString()]
            );

            await recordAuditLog(client, {
              action: 'ADMIT_CARD_READY',
              entityType: 'admit_card',
              entityId: admitCardId,
              details: { candidateId, allocationId, cardVersion, queueName },
            });
          });
        }
      );
    },
    {
      connection: createBullConnection(),
      concurrency: queueName === QUEUE_NAMES.ADMIT_CARD_PRIORITY ? 10 : 5,
    }
  );
}

