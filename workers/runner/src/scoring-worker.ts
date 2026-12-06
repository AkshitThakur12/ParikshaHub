import {
  ClockService,
  QUEUE_NAMES,
  claimProcessedEvent,
  computeDistributionStats,
  createBullConnection,
  logInfo,
  normaliseScore,
  recordAuditLog,
  runWithContext,
  scoreSheet,
  withTransaction,
  type AnswerKeyQuestionSpec,
  type EventEnvelope,
} from '@parikshahub/shared';
import { Worker } from 'bullmq';

const SERVICE = 'scoring-worker';

async function finalizeScoringRunIfReady(
  scoringRunId: string,
  answerKeyVersion: number,
  normalisationVersion: number
) {
  await withTransaction(async (client) => {
    // Advisory lock per scoringRunId prevents concurrent finalization races
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [scoringRunId]);

    const runRes = await client.query<{
      status: string;
      total_sheets: number;
    }>(`SELECT status, total_sheets FROM scoring_runs WHERE id = $1 FOR UPDATE`, [
      scoringRunId,
    ]);
    if ((runRes.rowCount ?? 0) === 0 || runRes.rows[0].status === 'COMPLETED') {
      return;
    }

    const countRes = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM candidate_scores WHERE scoring_run_id = $1`,
      [scoringRunId]
    );
    const processed = Number(countRes.rows[0].cnt);

    await client.query(
      `UPDATE scoring_runs SET processed_sheets = $2 WHERE id = $1`,
      [scoringRunId, processed]
    );

    if (processed < runRes.rows[0].total_sheets) {
      return;
    }

    // Load all raw scores for this run and compute shift + overall stats using exact Decimal math
    const scoresRes = await client.query<{
      candidate_id: string;
      shift_id: string;
      raw_score: string;
    }>(
      `SELECT candidate_id, shift_id, raw_score::text
       FROM candidate_scores WHERE scoring_run_id = $1`,
      [scoringRunId]
    );

    const allRaw = scoresRes.rows.map((r) => r.raw_score);
    const overallStats = computeDistributionStats(allRaw);

    const byShift = new Map<string, string[]>();
    for (const r of scoresRes.rows) {
      const arr = byShift.get(r.shift_id) ?? [];
      arr.push(r.raw_score);
      byShift.set(r.shift_id, arr);
    }

    const shiftStatsMap = new Map<string, { mean: string; stdDev: string }>();
    for (const [shiftId, values] of byShift.entries()) {
      const sStats = computeDistributionStats(values);
      shiftStatsMap.set(shiftId, { mean: sStats.mean, stdDev: sStats.stdDev });

      await client.query(
        `INSERT INTO shift_stats
           (scoring_run_id, shift_id, normalisation_version, shift_mean, shift_stddev, overall_mean, overall_stddev, candidate_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (scoring_run_id, shift_id) DO UPDATE
         SET shift_mean = EXCLUDED.shift_mean,
             shift_stddev = EXCLUDED.shift_stddev,
             overall_mean = EXCLUDED.overall_mean,
             overall_stddev = EXCLUDED.overall_stddev,
             candidate_count = EXCLUDED.candidate_count`,
        [
          scoringRunId,
          shiftId,
          normalisationVersion,
          sStats.mean,
          sStats.stdDev,
          overallStats.mean,
          overallStats.stdDev,
          sStats.count,
        ]
      );
    }

    // Update normalised scores atomically
    for (const r of scoresRes.rows) {
      const s = shiftStatsMap.get(r.shift_id)!;
      const norm = normaliseScore(
        r.raw_score,
        s.mean,
        s.stdDev,
        overallStats.mean,
        overallStats.stdDev
      );
      await client.query(
        `UPDATE candidate_scores
         SET normalised_score = $4
         WHERE candidate_id = $1 AND shift_id = $2 AND scoring_run_id = $3`,
        [r.candidate_id, r.shift_id, scoringRunId, norm]
      );
    }

    const now = await ClockService.now();
    await client.query(
      `UPDATE scoring_runs
       SET status = 'COMPLETED', processed_sheets = $2, completed_at = $3
       WHERE id = $1`,
      [scoringRunId, processed, now.toISOString()]
    );

    await recordAuditLog(client, {
      action: 'SCORING_RUN_COMPLETED',
      entityType: 'scoring_run',
      entityId: scoringRunId,
      details: {
        answerKeyVersion,
        normalisationVersion,
        processed,
        overallMean: overallStats.mean,
        overallStdDev: overallStats.stdDev,
      },
    });
  });
}

export function startScoringWorker(): Worker {
  const consumerName = 'scoring-worker';
  logInfo(SERVICE, 'Starting scoring worker');

  return new Worker<
    EventEnvelope<{
      scoringRunId: string;
      answerKeyVersion: number;
      normalisationVersion: number;
      sheetIds?: string[];
    }>
  >(
    QUEUE_NAMES.SCORING_JOBS,
    async (job) => {
      const env = job.data;
      await runWithContext(
        { correlationId: env.correlationId, causationId: env.eventId },
        async () => {
          const p = env.payload;

          if (env.eventType === 'ScoringChunkRequested' && p.sheetIds && p.sheetIds.length > 0) {
            await withTransaction(async (client) => {
              const claimed = await claimProcessedEvent(client, env.eventId, consumerName);
              if (!claimed) return;

              await client.query(
                `UPDATE scoring_runs SET status = 'RUNNING' WHERE id = $1 AND status = 'QUEUED'`,
                [p.scoringRunId]
              );

              const sheetsRes = await client.query<{
                id: string;
                candidate_id: string;
                shift_id: string;
                image_hash: string;
                responses: Record<string, string | null>;
              }>(
                `SELECT id, candidate_id, shift_id, image_hash, responses
                 FROM omr_sheets
                 WHERE id = ANY($1::text[]) AND status IN ('UPLOADED', 'SCORED')`,
                [p.sheetIds]
              );

              // Load answer keys per shift for this version
              const keysRes = await client.query<{
                shift_id: string;
                questions: AnswerKeyQuestionSpec[];
              }>(
                `SELECT shift_id, questions FROM answer_keys WHERE version = $1`,
                [p.answerKeyVersion]
              );
              const keyMap = new Map(keysRes.rows.map((k) => [k.shift_id, k.questions]));
              const now = await ClockService.now();

              for (const sheet of sheetsRes.rows) {
                const keySpecs = keyMap.get(sheet.shift_id);
                if (!keySpecs) {
                  throw new Error(
                    `Missing answer key v${p.answerKeyVersion} for shift ${sheet.shift_id}`
                  );
                }

                const scored = scoreSheet(sheet.responses || {}, keySpecs);

                await client.query(
                  `INSERT INTO candidate_scores
                     (candidate_id, shift_id, scoring_run_id, sheet_image_hash, answer_key_version, normalisation_version,
                      raw_score, normalised_score, correct_count, wrong_count, blank_count, dropped_count, breakdown, scored_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12::jsonb, $13)
                   ON CONFLICT (candidate_id, shift_id, scoring_run_id) DO UPDATE
                   SET raw_score = EXCLUDED.raw_score,
                       correct_count = EXCLUDED.correct_count,
                       wrong_count = EXCLUDED.wrong_count,
                       blank_count = EXCLUDED.blank_count,
                       dropped_count = EXCLUDED.dropped_count,
                       breakdown = EXCLUDED.breakdown,
                       scored_at = EXCLUDED.scored_at`,
                  [
                    sheet.candidate_id,
                    sheet.shift_id,
                    p.scoringRunId,
                    sheet.image_hash,
                    p.answerKeyVersion,
                    p.normalisationVersion,
                    scored.rawScore,
                    scored.correctCount,
                    scored.wrongCount,
                    scored.blankCount,
                    scored.droppedCount,
                    JSON.stringify(scored.breakdown),
                    now.toISOString(),
                  ]
                );

                await client.query(
                  `UPDATE omr_sheets SET status = 'SCORED', updated_at = $2 WHERE id = $1`,
                  [sheet.id, now.toISOString()]
                );
              }
            });
          }

          await finalizeScoringRunIfReady(
            p.scoringRunId,
            p.answerKeyVersion,
            p.normalisationVersion
          );
        }
      );
    },
    {
      connection: createBullConnection(),
      concurrency: 4,
    }
  );
}

