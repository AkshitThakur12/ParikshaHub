import { compareMeritEntries, sha256 } from '@parikshahub/shared';
import type { PoolClient } from 'pg';

export interface MeritCandidateInput {
  candidate_id: string;
  shift_id: string;
  raw_score: string;
  normalised_score: string;
  wrong_count: number;
  date_of_birth: string;
}

export interface MeritBuiltRow {
  rank: number;
  candidateId: string;
  shiftId: string;
  rawScore: string;
  normalisedScore: string;
  wrongCount: number;
  dateOfBirth: string;
  selectedDepartment: string | null;
  tieBrokenAtLevel: 'SCORE' | 'WRONG_ANSWERS' | 'DOB' | 'CANDIDATE_ID';
}

export async function buildMeritEntriesFromScores(
  client: PoolClient,
  scoringRunId: string
): Promise<{ rows: MeritBuiltRow[]; meritHash: string }> {
  const scoresRes = await client.query<{
    candidate_id: string;
    shift_id: string;
    raw_score: string;
    normalised_score: string;
    wrong_count: number;
    date_of_birth: string | Date;
  }>(
    `SELECT cs.candidate_id, cs.shift_id, cs.raw_score::text, cs.normalised_score::text,
            cs.wrong_count, u.date_of_birth
     FROM candidate_scores cs
     JOIN users u ON u.id = cs.candidate_id
     WHERE cs.scoring_run_id = $1`,
    [scoringRunId]
  );

  const normalizedInputs: MeritCandidateInput[] = scoresRes.rows.map((r) => ({
    candidate_id: r.candidate_id,
    shift_id: r.shift_id,
    raw_score: Number(r.raw_score).toFixed(2),
    normalised_score: Number(r.normalised_score).toFixed(2),
    wrong_count: Number(r.wrong_count),
    date_of_birth:
      r.date_of_birth instanceof Date
        ? r.date_of_birth.toISOString().slice(0, 10)
        : String(r.date_of_birth).slice(0, 10),
  }));

  normalizedInputs.sort((a, b) => {
    const res = compareMeritEntries(
      {
        candidateId: a.candidate_id,
        normalisedScore: a.normalised_score,
        wrongCount: a.wrong_count,
        dateOfBirth: a.date_of_birth,
      },
      {
        candidateId: b.candidate_id,
        normalisedScore: b.normalised_score,
        wrongCount: b.wrong_count,
        dateOfBirth: b.date_of_birth,
      }
    );
    return res.cmp;
  });

  // Load department vacancies deterministically
  const deptRes = await client.query<{ id: string; vacancy_count: number }>(
    `SELECT id, vacancy_count FROM departments ORDER BY id ASC`
  );
  const deptSlots: string[] = [];
  for (const d of deptRes.rows) {
    for (let i = 0; i < d.vacancy_count; i++) {
      deptSlots.push(d.id);
    }
  }

  const built: MeritBuiltRow[] = normalizedInputs.map((item, idx) => {
    let tieLevel: 'SCORE' | 'WRONG_ANSWERS' | 'DOB' | 'CANDIDATE_ID' = 'SCORE';
    if (idx > 0) {
      const prev = normalizedInputs[idx - 1];
      tieLevel = compareMeritEntries(
        {
          candidateId: prev.candidate_id,
          normalisedScore: prev.normalised_score,
          wrongCount: prev.wrong_count,
          dateOfBirth: prev.date_of_birth,
        },
        {
          candidateId: item.candidate_id,
          normalisedScore: item.normalised_score,
          wrongCount: item.wrong_count,
          dateOfBirth: item.date_of_birth,
        }
      ).level;
    }

    return {
      rank: idx + 1,
      candidateId: item.candidate_id,
      shiftId: item.shift_id,
      rawScore: item.raw_score,
      normalisedScore: item.normalised_score,
      wrongCount: item.wrong_count,
      dateOfBirth: item.date_of_birth,
      selectedDepartment: deptSlots[idx] ?? null,
      tieBrokenAtLevel: tieLevel,
    };
  });

  const canonical = JSON.stringify(
    built.map((b) => [
      b.rank,
      b.candidateId,
      b.shiftId,
      b.rawScore,
      b.normalisedScore,
      b.wrongCount,
      b.dateOfBirth,
      b.selectedDepartment,
    ])
  );
  const meritHash = sha256(canonical);

  return { rows: built, meritHash };
}

