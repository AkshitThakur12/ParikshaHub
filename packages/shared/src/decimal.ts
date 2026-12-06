import Decimal from 'decimal.js';
import type { AnswerKeyQuestionSpec } from './types';

Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

export const SCORE_CORRECT = new Decimal('1.00');
export const SCORE_WRONG = new Decimal('-0.25');
export const SCORE_BLANK = new Decimal('0.00');
export const SCORE_DROPPED = new Decimal('1.00');

export interface QuestionScoreDetail {
  questionNo: number;
  candidateAnswer: string | null;
  outcome: 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED';
  marks: string;
  validOptions: string[];
}

export interface SheetScoreResult {
  rawScore: string;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedCount: number;
  breakdown: QuestionScoreDetail[];
}

export function scoreSheet(
  responses: Record<string, string | null | undefined>,
  keySpecs: AnswerKeyQuestionSpec[]
): SheetScoreResult {
  let raw = new Decimal(0);
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedCount = 0;
  const breakdown: QuestionScoreDetail[] = [];

  const sortedSpecs = [...keySpecs].sort((a, b) => a.questionNo - b.questionNo);
  for (const spec of sortedSpecs) {
    const rawAns = responses[String(spec.questionNo)] ?? null;
    const ans = rawAns ? rawAns.trim().toUpperCase() : null;

    if (spec.type === 'DROPPED') {
      droppedCount += 1;
      raw = raw.plus(SCORE_DROPPED);
      breakdown.push({
        questionNo: spec.questionNo,
        candidateAnswer: ans,
        outcome: 'DROPPED',
        marks: SCORE_DROPPED.toFixed(2),
        validOptions: spec.validOptions,
      });
      continue;
    }

    if (!ans || ans === '') {
      blankCount += 1;
      breakdown.push({
        questionNo: spec.questionNo,
        candidateAnswer: null,
        outcome: 'BLANK',
        marks: SCORE_BLANK.toFixed(2),
        validOptions: spec.validOptions,
      });
      continue;
    }

    const validSet = new Set(spec.validOptions.map((o) => o.trim().toUpperCase()));
    if (validSet.has(ans)) {
      correctCount += 1;
      raw = raw.plus(SCORE_CORRECT);
      breakdown.push({
        questionNo: spec.questionNo,
        candidateAnswer: ans,
        outcome: 'CORRECT',
        marks: SCORE_CORRECT.toFixed(2),
        validOptions: spec.validOptions,
      });
    } else {
      wrongCount += 1;
      raw = raw.plus(SCORE_WRONG);
      breakdown.push({
        questionNo: spec.questionNo,
        candidateAnswer: ans,
        outcome: 'WRONG',
        marks: SCORE_WRONG.toFixed(2),
        validOptions: spec.validOptions,
      });
    }
  }

  return {
    rawScore: raw.toFixed(2),
    correctCount,
    wrongCount,
    blankCount,
    droppedCount,
    breakdown,
  };
}

export interface DistributionStats {
  mean: string;
  stdDev: string;
  count: number;
}

export function computeDistributionStats(values: Array<string | number>): DistributionStats {
  if (values.length === 0) {
    return { mean: '0.000000', stdDev: '0.000000', count: 0 };
  }
  const decimals = values.map((v) => new Decimal(v));
  const n = new Decimal(decimals.length);
  const sum = decimals.reduce((acc, d) => acc.plus(d), new Decimal(0));
  const mean = sum.div(n);

  const variance = decimals
    .reduce((acc, d) => {
      const diff = d.minus(mean);
      return acc.plus(diff.times(diff));
    }, new Decimal(0))
    .div(n);

  const stdDev = variance.sqrt();
  return {
    mean: mean.toFixed(6),
    stdDev: stdDev.toFixed(6),
    count: values.length,
  };
}

/**
 * Exact brief formula:
 * normalised = round(((raw - shiftMean) / shiftStdDev) * overallStdDev + overallMean, 2)
 */
export function normaliseScore(
  rawScore: string | number,
  shiftMean: string | number,
  shiftStdDev: string | number,
  overallMean: string | number,
  overallStdDev: string | number
): string {
  const raw = new Decimal(rawScore);
  const sMean = new Decimal(shiftMean);
  const sStd = new Decimal(shiftStdDev);
  const oMean = new Decimal(overallMean);
  const oStd = new Decimal(overallStdDev);

  if (sStd.isZero()) {
    return oMean.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  }

  const z = raw.minus(sMean).div(sStd);
  const norm = z.times(oStd).plus(oMean);
  return norm.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export interface MeritSortable {
  candidateId: string;
  normalisedScore: string | number;
  wrongCount: number;
  dateOfBirth: string; // ISO YYYY-MM-DD
}

export function compareMeritEntries(a: MeritSortable, b: MeritSortable): {
  cmp: number;
  level: 'SCORE' | 'WRONG_ANSWERS' | 'DOB' | 'CANDIDATE_ID';
} {
  const scoreA = new Decimal(a.normalisedScore);
  const scoreB = new Decimal(b.normalisedScore);
  if (!scoreA.equals(scoreB)) {
    return { cmp: scoreB.comparedTo(scoreA), level: 'SCORE' };
  }
  if (a.wrongCount !== b.wrongCount) {
    return { cmp: a.wrongCount - b.wrongCount, level: 'WRONG_ANSWERS' };
  }
  if (a.dateOfBirth !== b.dateOfBirth) {
    return {
      cmp: a.dateOfBirth < b.dateOfBirth ? -1 : 1,
      level: 'DOB',
    };
  }
  return {
    cmp: a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0,
    level: 'CANDIDATE_ID',
  };
}

