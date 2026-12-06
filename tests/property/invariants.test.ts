import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

type PayStatus = 'INITIATED' | 'PENDING' | 'CAPTURED' | 'FAILED' | 'REFUNDED' | 'WAIVED';
const TERMINAL = new Set<PayStatus>(['CAPTURED', 'REFUNDED', 'WAIVED']);

function applyPaymentTransitionPure(current: PayStatus, incoming: PayStatus): PayStatus {
  if (TERMINAL.has(current)) return current;
  return incoming;
}

interface SimCentre {
  id: string;
  district: number;
  cap: number;
  gfCap: number;
  scribeCap: number;
  used: number;
  gfUsed: number;
  scribeUsed: number;
}

interface SimCandidate {
  id: string;
  appliedAt: number;
  needsGf: boolean;
  needsScribe: boolean;
  prefs: [number, number, number];
}

function allocateDeterministicPure(candidates: SimCandidate[], centres: SimCentre[]) {
  const slots = centres.map((c) => ({ ...c })).sort((a, b) => a.id.localeCompare(b.id));
  const acc = candidates.filter((c) => c.needsGf || c.needsScribe);
  const gen = candidates.filter((c) => !c.needsGf && !c.needsScribe);
  const cmp = (a: SimCandidate, b: SimCandidate) =>
    a.appliedAt !== b.appliedAt ? a.appliedAt - b.appliedAt : a.id.localeCompare(b.id);
  acc.sort(cmp);
  gen.sort(cmp);

  const assignments = new Map<string, string>();
  for (const cand of [...acc, ...gen]) {
    const canFit = (s: SimCentre) =>
      s.used < s.cap &&
      (!cand.needsGf || s.gfUsed < s.gfCap) &&
      (!cand.needsScribe || s.scribeUsed < s.scribeCap);

    let chosen: SimCentre | undefined;
    for (const pref of cand.prefs) {
      chosen = slots.find((s) => s.district === pref && canFit(s));
      if (chosen) break;
    }
    if (!chosen) chosen = slots.find(canFit);
    if (chosen) {
      chosen.used += 1;
      if (cand.needsGf) chosen.gfUsed += 1;
      if (cand.needsScribe) chosen.scribeUsed += 1;
      assignments.set(cand.id, chosen.id);
    }
  }
  return { assignments, slots };
}

describe('Property-Based Invariant Checks (Invariants 1, 2, 3, 4)', () => {
  it('Invariant 1: Terminal payment states are never overwritten by randomized callback sequences', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom<PayStatus>('PENDING', 'CAPTURED', 'FAILED', 'REFUNDED', 'WAIVED'),
          { minLength: 1, maxLength: 30 }
        ),
        (events) => {
          let state: PayStatus = 'INITIATED';
          let firstTerminal: PayStatus | null = null;
          for (const ev of events) {
            state = applyPaymentTransitionPure(state, ev);
            if (TERMINAL.has(state) && firstTerminal === null) {
              firstTerminal = state;
            }
            if (firstTerminal !== null) {
              expect(state).toBe(firstTerminal);
            }
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  it('Invariants 2 & 3: Seat allocation is strictly deterministic and never exceeds capacity', () => {
    const candArb = fc.record<SimCandidate>({
      id: fc.uuid(),
      appliedAt: fc.integer({ min: 1, max: 10000 }),
      needsGf: fc.boolean(),
      needsScribe: fc.boolean(),
      prefs: fc.tuple(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 })
      ),
    });

    const centreArb = fc.record({
      id: fc.uuid(),
      district: fc.integer({ min: 1, max: 5 }),
      cap: fc.integer({ min: 5, max: 30 }),
      gfCap: fc.integer({ min: 1, max: 10 }),
      scribeCap: fc.integer({ min: 1, max: 5 }),
    });

    fc.assert(
      fc.property(
        fc.array(candArb, { minLength: 5, maxLength: 60 }),
        fc.array(centreArb, { minLength: 2, maxLength: 10 }),
        (rawCands, rawCentres) => {
          const centres: SimCentre[] = rawCentres.map((c, idx) => ({
            ...c,
            id: `CTR-${idx}`,
            gfCap: Math.min(c.gfCap, c.cap),
            scribeCap: Math.min(c.scribeCap, c.cap),
            used: 0,
            gfUsed: 0,
            scribeUsed: 0,
          }));
          const cands = rawCands.map((c, idx) => ({ ...c, id: `CAND-${idx}` }));

          const run1 = allocateDeterministicPure(cands, centres);
          const shuffled = [...cands].reverse();
          const run2 = allocateDeterministicPure(shuffled, centres);

          // Invariant 2: Exact determinism regardless of input order
          expect(Array.from(run1.assignments.entries()).sort()).toEqual(
            Array.from(run2.assignments.entries()).sort()
          );

          // Invariant 3: Capacity never exceeded
          for (const slot of run1.slots) {
            expect(slot.used).toBeLessThanOrEqual(slot.cap);
            expect(slot.gfUsed).toBeLessThanOrEqual(slot.gfCap);
            expect(slot.scribeUsed).toBeLessThanOrEqual(slot.scribeCap);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('Invariant 4: Out-of-order attendance ABSENT + duplicate sheet ingestion never allows scoring', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant('UPLOAD_SHEET' as const),
            fc.constant('MARK_ABSENT' as const),
            fc.constant('DUPLICATE_UPLOAD' as const)
          ),
          { minLength: 1, maxLength: 20 }
        ),
        (actions) => {
          let sheetCount = 0;
          let attendanceAbsent = false;
          let sheetStatus: 'NONE' | 'UPLOADED' | 'ABSENT_CONFLICT' = 'NONE';

          for (const act of actions) {
            if (act === 'MARK_ABSENT') {
              attendanceAbsent = true;
              if (sheetStatus === 'UPLOADED') sheetStatus = 'ABSENT_CONFLICT';
            } else {
              if (sheetCount === 0) {
                sheetCount = 1;
                sheetStatus = attendanceAbsent ? 'ABSENT_CONFLICT' : 'UPLOADED';
              }
            }
          }

          expect(sheetCount).toBeLessThanOrEqual(1);
          if (attendanceAbsent && sheetCount === 1) {
            expect(sheetStatus).toBe('ABSENT_CONFLICT');
          }
        }
      ),
      { numRuns: 150 }
    );
  });
});

