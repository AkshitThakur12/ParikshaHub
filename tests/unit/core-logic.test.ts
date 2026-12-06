import { describe, expect, it } from 'vitest';
import {
  compareMeritEntries,
  computeDistributionStats,
  downcastResultPublishedToV1,
  getContext,
  normaliseScore,
  runWithContext,
  scoreSheet,
  signDepartmentWebhook,
  signQrToken,
  upcastResultPublished,
  verifyDepartmentWebhook,
  verifyQrToken,
  type EventEnvelope,
  type ResultPublishedV1,
} from '@parikshahub/shared';

describe('Scoring & Shift Normalization Math', () => {
  it('scores single, multi, dropped, blank, and wrong answers accurately', () => {
    const res = scoreSheet(
      { '1': 'A', '2': 'B', '3': 'C', '4': null },
      [
        { questionNo: 1, type: 'SINGLE', validOptions: ['A'] },
        { questionNo: 2, type: 'MULTI', validOptions: ['B', 'D'] },
        { questionNo: 3, type: 'SINGLE', validOptions: ['A'] },
        { questionNo: 4, type: 'DROPPED', validOptions: [] },
        { questionNo: 5, type: 'SINGLE', validOptions: ['C'] },
      ]
    );
    // Q1 +1, Q2 +1, Q3 -0.25, Q4 +1 (dropped), Q5 0 (blank) = 2.75
    expect(res.rawScore).toBe('2.75');
    expect(res.correctCount).toBe(2);
    expect(res.wrongCount).toBe(1);
    expect(res.blankCount).toBe(1);
    expect(res.droppedCount).toBe(1);
  });

  it('applies exact shift normalization formula rounded to 2 decimals', () => {
    const shiftScores = ['10.00', '20.00', '30.00'];
    const overallScores = ['10.00', '20.00', '30.00', '40.00'];
    const sStats = computeDistributionStats(shiftScores);
    const oStats = computeDistributionStats(overallScores);

    const norm = normaliseScore('30.00', sStats.mean, sStats.stdDev, oStats.mean, oStats.stdDev);
    // z = (30 - 20) / 8.1649658 = +1.22474487; * 11.1803398 + 25 = 38.69
    expect(norm).toBe('38.69');
  });

  it('handles zero stdDev safely without NaN', () => {
    expect(normaliseScore('15.00', '15.00', '0.000000', '20.00', '5.00')).toBe('20.00');
  });

  it('applies merit tie-breakers in exact order: normalised DESC, wrong ASC, dob ASC, id ASC', () => {
    const a = { candidateId: 'C2', normalisedScore: '50.00', wrongCount: 2, dateOfBirth: '1998-01-01' };
    const b = { candidateId: 'C1', normalisedScore: '50.00', wrongCount: 1, dateOfBirth: '1999-01-01' };
    expect(compareMeritEntries(a, b).cmp).toBeGreaterThan(0); // b wins (fewer wrong)
    expect(compareMeritEntries(a, b).level).toBe('WRONG_ANSWERS');

    const c = { candidateId: 'C3', normalisedScore: '50.00', wrongCount: 1, dateOfBirth: '1997-05-01' };
    expect(compareMeritEntries(b, c).cmp).toBeGreaterThan(0); // c wins (earlier DOB)
    expect(compareMeritEntries(b, c).level).toBe('DOB');
  });
});

describe('Crypto & Event Schema Evolution', () => {
  it('signs and verifies QR tokens', () => {
    const token = signQrToken({
      admitCardId: 'AC-1',
      candidateId: 'CAND-0001',
      cardVersion: 2,
      shiftId: 'SHIFT_1',
      centreId: 'CTR-001',
    });
    const decoded = verifyQrToken(token);
    expect(decoded?.candidateId).toBe('CAND-0001');
    expect(verifyQrToken(`${token}tampered`)).toBeNull();
  });

  it('signs and verifies department HMAC webhooks', () => {
    const body = JSON.stringify({ revision: 1 });
    const sig = signDepartmentWebhook(body, '1700000000', 'evt-1', 'secret-1');
    expect(verifyDepartmentWebhook(body, '1700000000', 'evt-1', sig, 'secret-1')).toBe(true);
    expect(verifyDepartmentWebhook(body, '1700000000', 'evt-1', sig, 'wrong')).toBe(false);
  });

  it('upcasts ResultPublished v1 -> v2 and downcasts v2 -> v1 cleanly', () => {
    const v1: EventEnvelope<ResultPublishedV1> = {
      eventId: 'evt-1',
      eventType: 'ResultPublished',
      schemaVersion: 1,
      correlationId: 'corr-1',
      occurredAt: '2026-12-25T10:00:00.000Z',
      payload: {
        revision: 1,
        candidateId: 'CAND-0001',
        shiftId: 'SHIFT_1',
        rawScore: '14.50',
        normalisedScore: '15.20',
        rank: 4,
        selectedDepartment: 'DEPT-01',
      },
    };
    const v2 = upcastResultPublished(v1);
    expect(v2.schemaVersion).toBe(2);
    expect(v2.payload.tieBreakerMetadata.tieBrokenAtLevel).toBe('SCORE');

    const backToV1 = downcastResultPublishedToV1(v2);
    expect(backToV1.schemaVersion).toBe(1);
    expect(backToV1.payload.rank).toBe(4);
  });

  it('propagates correlationId and causationId across AsyncLocalStorage contexts', () => {
    const out = runWithContext(
      { correlationId: 'corr-xyz', causationId: 'evt-123' },
      () => getContext()
    );
    expect(out.correlationId).toBe('corr-xyz');
    expect(out.causationId).toBe('evt-123');
  });

  it('breaks final merit ties deterministically by candidateId ASC', () => {
    const a = { candidateId: 'CAND-0010', normalisedScore: '40.00', wrongCount: 1, dateOfBirth: '1999-01-01' };
    const b = { candidateId: 'CAND-0002', normalisedScore: '40.00', wrongCount: 1, dateOfBirth: '1999-01-01' };
    expect(compareMeritEntries(a, b).cmp).toBeGreaterThan(0);
    expect(compareMeritEntries(a, b).level).toBe('CANDIDATE_ID');
  });
});

