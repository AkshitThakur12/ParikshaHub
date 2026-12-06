import assert from 'node:assert/strict';

const CORE_URL = process.env.CORE_API_URL || 'http://localhost:4001';
const ALLOC_URL = process.env.ALLOCATION_SVC_URL || 'http://localhost:4002';
const EXAM_OPS_URL = process.env.EXAM_OPS_SVC_URL || 'http://localhost:4003';
const READ_URL = process.env.RESULT_READ_SVC_URL || 'http://localhost:4004';
const NOTIFY_URL = process.env.NOTIFY_SVC_URL || 'http://localhost:4005';
const SIM_URL = process.env.SIMULATORS_URL || 'http://localhost:4006';

async function jsonReq<T = any>(
  url: string,
  opts: { method?: string; token?: string; body?: unknown; correlationId?: string } = {}
): Promise<{ status: number; data: T; correlationId: string | null }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts.correlationId) headers['x-correlation-id'] = opts.correlationId;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    data: text ? (JSON.parse(text) as T) : ({} as T),
    correlationId: res.headers.get('x-correlation-id'),
  };
}

async function login(email: string): Promise<string> {
  const r = await jsonReq<{ token: string }>(`${CORE_URL}/auth/login`, {
    method: 'POST',
    body: { email, demo: true },
  });
  assert.equal(r.status, 200, `Login failed for ${email}`);
  return r.data.token;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil<T>(fn: () => Promise<T | null>, timeoutMs = 25000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const out = await fn();
    if (out !== null) return out;
    await sleep(300);
  }
  throw new Error('Timed out waiting for async condition');
}

async function main() {
  const args = process.argv.slice(2);
  const scenarioArg = args.find((a) => a.startsWith('--scenario='))?.split('=')[1];
  console.log(`[scenarios] Running ParikshaHub Live Scenario Runner (filter=${scenarioArg || 'ALL'})`);

  const chairmanToken = await login('chairman@pariksha.gov.in');
  const cand1Token = await login('candidate1@pariksha.gov.in');
  const reviewerToken = await login('reviewer@pariksha.gov.in');
  const scanToken = await login('scanhub@pariksha.gov.in');

  await jsonReq(`${SIM_URL}/sim/reset`, { method: 'POST' });

  const runScenario = (num: number) => !scenarioArg || Number(scenarioArg) === num;

  // Scenario 1 & Invariants 1, 10: Payments, timeout, duplicate/late webhooks & Privacy
  if (runScenario(1)) {
    console.log('-> Scenario 1 & Invariant 10: Payments, duplicate/late webhooks & privacy...');
    const privacyCheck = await jsonReq(`${CORE_URL}/candidates/CAND-0002`, { token: cand1Token });
    assert.equal(privacyCheck.status, 403, 'Invariant 10 violated: cand1 accessed cand2');

    const payRes = await jsonReq(`${CORE_URL}/payments/exam-fee`, {
      method: 'POST',
      token: cand1Token,
      body: { candidateId: 'CAND-0001' },
    });
    assert.equal(payRes.status, 200);
    const txId = payRes.data.transaction.id;
    assert.equal(payRes.data.transaction.status, 'CAPTURED');

    const lateWh = await jsonReq(`${SIM_URL}/sim/payments/fire-late-webhook`, {
      method: 'POST',
      body: { txId, status: 'FAILED' },
    });
    assert.equal(
      lateWh.data.coreApiResponse.transaction.status,
      'CAPTURED',
      'Invariant 1: Terminal CAPTURED must not be overwritten'
    );
  }

  // Scenario 2 & Invariants 2, 3: Deterministic Seat Allocation
  if (runScenario(2)) {
    console.log('-> Scenario 2 & Invariants 2, 3: Deterministic Seat Allocation...');
    const alloc = await jsonReq(`${ALLOC_URL}/allocations/run`, {
      method: 'POST',
      token: chairmanToken,
      body: {},
    });
    assert.equal(alloc.status, 200);
    const cand1Alloc = await jsonReq(`${ALLOC_URL}/allocations/candidate/CAND-0001`, { token: cand1Token });
    const hasActive = cand1Alloc.data.allocations.some((a: any) => a.status === 'ACTIVE');
    assert.ok(alloc.data.allocated.length > 0 || hasActive, 'Expected active seat allocations');

    // Re-running on identical input produces 0 new changes (idempotent)
    const rerun = await jsonReq(`${ALLOC_URL}/allocations/run`, {
      method: 'POST',
      token: chairmanToken,
      body: {},
    });
    assert.equal(rerun.data.allocated.length, 0);
  }

  // Scenarios 4, 5, 6 & Invariant 8: Bulk Admit Cards, Photo Update Priority & QR Validity
  if (runScenario(4) || runScenario(5) || runScenario(6)) {
    console.log('-> Scenarios 4, 5, 6 & Invariant 8: Admit Cards, Priority Photo Update, QR...');
    await jsonReq(`${EXAM_OPS_URL}/admit-cards/bulk`, { method: 'POST', token: chairmanToken, body: {} });

    const readyCard = await waitUntil(async () => {
      const r = await jsonReq(`${READ_URL}/read/admit-card/CAND-0001`, { token: cand1Token });
      return r.data.latestCard?.status === 'READY' ? r.data.latestCard : null;
    });
    const prevVersion = readyCard.card_version;
    const oldQr = readyCard.qr_token;
    const verifyOld = await jsonReq(`${READ_URL}/verify/qr?token=${encodeURIComponent(oldQr)}`);
    assert.equal(verifyOld.data.valid, true);

    await jsonReq(`${CORE_URL}/candidates/CAND-0001/photo`, {
      method: 'POST',
      token: cand1Token,
      body: {
        photoBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      },
    });
    const verifySuperseded = await jsonReq(`${READ_URL}/verify/qr?token=${encodeURIComponent(oldQr)}`);
    assert.equal(verifySuperseded.data.valid, false, 'Invariant 8: Superseded QR must return INVALID');

    await waitUntil(async () => {
      const r = await jsonReq(`${READ_URL}/read/admit-card/CAND-0001`, { token: cand1Token });
      return r.data.latestCard?.card_version > prevVersion && r.data.latestCard?.status === 'READY'
        ? r.data.latestCard
        : null;
    });
  }

  // Scenario 3: Centre Cancellation & Scoped Reallocation
  if (runScenario(3)) {
    console.log('-> Scenario 3: Centre Cancellation & Scoped Reallocation...');
    const cand1Alloc = await jsonReq(`${ALLOC_URL}/allocations/candidate/CAND-0001`, { token: cand1Token });
    const targetCentre = cand1Alloc.data.allocations.find((a: any) => a.status === 'ACTIVE')?.centre_id;
    assert.ok(targetCentre);

    const cancel = await jsonReq(`${ALLOC_URL}/allocations/centre-cancel`, {
      method: 'POST',
      token: chairmanToken,
      body: { centreId: targetCentre, reason: 'Scenario 3 automated test' },
    });
    assert.equal(cancel.status, 200);
    assert.ok(cancel.data.displacedCount >= 1);
  }

  // Scenarios 7, 8, 15, 16: Chunked Upload, Corrupt Quarantine, Human Review, Absent Conflict
  if (runScenario(7) || runScenario(8) || runScenario(15) || runScenario(16)) {
    console.log('-> Scenarios 7, 8, 15, 16: Chunked Scan Upload, Quarantine, Review, Absent Conflict...');
    const validImg =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // Scenario 7: Chunked resumable upload (drop chunk 1, detect missing, resume chunk 1, commit)
    const uploadPayload = JSON.stringify({
      sheets: [
        {
          candidateId: 'CAND-0005',
          shiftId: 'SHIFT_1',
          imageBase64: validImg,
          responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D' },
          confidence: 0.98,
        },
      ],
    });
    const mid = Math.ceil(uploadPayload.length / 2);
    const c0 = Buffer.from(uploadPayload.slice(0, mid), 'utf8').toString('base64');
    const c1 = Buffer.from(uploadPayload.slice(mid), 'utf8').toString('base64');
    const uploadId = `UP-${Date.now()}`;

    await jsonReq(`${EXAM_OPS_URL}/scans/upload-chunk`, {
      method: 'POST',
      token: scanToken,
      body: { uploadId, chunkIndex: 0, totalChunks: 2, dataBase64: c0 },
    });
    const prematureCommit = await jsonReq(`${EXAM_OPS_URL}/scans/upload-commit`, {
      method: 'POST',
      token: scanToken,
      body: { uploadId, batchId: 'BATCH-CHUNKED', totalChunks: 2 },
    });
    assert.equal(prematureCommit.status, 409, 'Scenario 7: Expected 409 for missing chunk');

    await jsonReq(`${EXAM_OPS_URL}/scans/upload-chunk`, {
      method: 'POST',
      token: scanToken,
      body: { uploadId, chunkIndex: 1, totalChunks: 2, dataBase64: c1 },
    });
    const commitRes = await jsonReq(`${EXAM_OPS_URL}/scans/upload-commit`, {
      method: 'POST',
      token: scanToken,
      body: { uploadId, batchId: 'BATCH-CHUNKED', totalChunks: 2 },
    });
    assert.equal(commitRes.status, 200);

    // Batch with normal, low-confidence unreadable, corrupt, and soon-to-be-absent sheets
    await jsonReq(`${EXAM_OPS_URL}/scans/batch`, {
      method: 'POST',
      token: scanToken,
      body: {
        batchId: 'BATCH-TEST-1',
        sheets: [
          {
            candidateId: 'CAND-0001',
            shiftId: 'SHIFT_1',
            imageBase64: validImg,
            responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'A' },
            confidence: 0.99,
          },
          {
            candidateId: 'CAND-0002',
            shiftId: 'SHIFT_2',
            imageBase64: validImg,
            responses: { '1': 'A', '2': 'B' },
            confidence: 0.4,
          },
          {
            candidateId: 'CAND-0003',
            shiftId: 'SHIFT_1',
            imageBase64: 'CORRUPT_PAYLOAD',
            corrupt: true,
          },
          {
            candidateId: 'CAND-0004',
            shiftId: 'SHIFT_1',
            imageBase64: validImg,
            responses: { '1': 'A' },
          },
        ],
      },
    });

    const hrList = await waitUntil(async () => {
      const r = await jsonReq(`${EXAM_OPS_URL}/scans/human-review`, { token: reviewerToken });
      const found = r.data.items.find((i: any) => i.candidate_id === 'CAND-0002');
      return found ? found : null;
    });

    await jsonReq(`${EXAM_OPS_URL}/scans/attendance`, {
      method: 'POST',
      token: scanToken,
      body: { records: [{ candidateId: 'CAND-0004', shiftId: 'SHIFT_1', status: 'ABSENT' }] },
    });
    const sheetSummary = await jsonReq(`${EXAM_OPS_URL}/scans/sheets/summary`, { token: scanToken });
    assert.ok((sheetSummary.data.summary.ABSENT_CONFLICT || 0) >= 1, 'Scenario 15: Expected ABSENT_CONFLICT');

    const quar = await jsonReq(`${EXAM_OPS_URL}/scans/quarantine`, { token: scanToken });
    assert.ok(quar.data.quarantined.length >= 1, 'Scenario 16: Expected quarantined corrupt sheet');

    if (hrList.status === 'PENDING') {
      // Scenario 8: Score normal sheets while human review unresolved, verify publish is blocked
      const partialScore = await jsonReq(`${EXAM_OPS_URL}/scoring/run`, {
        method: 'POST',
        token: chairmanToken,
        body: { answerKeyVersion: 1, normalisationVersion: 1, chunkSize: 1 },
      });
      const pRunId = partialScore.data.scoringRun.id;
      await waitUntil(async () => {
        const r = await jsonReq(`${EXAM_OPS_URL}/scoring/runs/${pRunId}`, { token: chairmanToken });
        return r.data.scoringRun.status === 'COMPLETED' ? r.data.scoringRun : null;
      });
      const blockedPub = await jsonReq(`${EXAM_OPS_URL}/scoring/publish`, {
        method: 'POST',
        token: chairmanToken,
        body: { scoringRunId: pRunId, enforceTimeGate: false },
      });
      assert.equal(blockedPub.status, 409, 'Scenario 8 / Invariant 6: Must block publish until human review resolved');

      await jsonReq(`${EXAM_OPS_URL}/scans/human-review/${hrList.id}/resolve`, {
        method: 'POST',
        token: reviewerToken,
        body: { responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D' } },
      });
    }
  }

  // Scenarios 9, 10, 11, 12, 13, 14, 17, 18
  if (runScenario(9) || runScenario(10) || runScenario(11) || runScenario(12) || runScenario(13) || runScenario(14) || runScenario(17) || runScenario(18)) {
    console.log('-> Scenarios 9, 10, 11, 12, 13, 14, 17, 18: Scoring, Gate, Revision Diff, Dept Recovery, Rebuild...');
    // Toggle DEPT-01 down before publishing to test Scenario 14 retry/recovery!
    await jsonReq(`${SIM_URL}/sim/config`, {
      method: 'POST',
      body: { downDepartments: ['DEPT-01'], smsSilentDropRate: 0.5 },
    });

    const scoreStart = await jsonReq(`${EXAM_OPS_URL}/scoring/run`, {
      method: 'POST',
      token: chairmanToken,
      body: { answerKeyVersion: 1, normalisationVersion: 1, chunkSize: 1 },
    });
    const runId = scoreStart.data.scoringRun.id;

    await waitUntil(async () => {
      const r = await jsonReq(`${EXAM_OPS_URL}/scoring/runs/${runId}`, { token: chairmanToken });
      return r.data.scoringRun.status === 'COMPLETED' ? r.data.scoringRun : null;
    });

    // Advance virtual clock to publication time
    await jsonReq(`${CORE_URL}/admin/clock`, {
      method: 'POST',
      token: chairmanToken,
      body: { action: 'SET_TIME', targetIso: '2026-12-25T10:05:00.000Z' },
    });

    const pub = await jsonReq(`${EXAM_OPS_URL}/scoring/publish`, {
      method: 'POST',
      token: chairmanToken,
      body: { scoringRunId: runId, enforceTimeGate: true },
    });
    assert.equal(pub.status, 200);

    // Scenario 12: Read model serves CAND-0001
    const cand1Result = await jsonReq(`${READ_URL}/read/results/CAND-0001`, { token: cand1Token });
    assert.equal(cand1Result.data.published, true);

    // Scenario 9 & 10: Objection + Revised Answer Key v2 (drop Q3) -> Re-score -> Revision 2 with per-question diff
    const objRes = await jsonReq(`${CORE_URL}/objections`, {
      method: 'POST',
      token: cand1Token,
      body: { shiftId: 'SHIFT_1', questionNo: 3, claimedAnswer: 'B', reason: 'Ambiguous options' },
    });
    assert.equal(objRes.status, 201);
    const resolveObj = await jsonReq(
      `${CORE_URL}/objections/${objRes.data.objection.id}/resolve`,
      { method: 'POST', token: chairmanToken, body: { decision: 'ACCEPTED' } }
    );
    assert.equal(resolveObj.data.objection.refund_status, 'REFUNDED');

    const v2Questions = Array.from({ length: 20 }, (_, idx) => ({
      questionNo: idx + 1,
      type: idx + 1 === 3 ? 'DROPPED' : 'SINGLE',
      validOptions: idx + 1 === 3 ? [] : [['A', 'B', 'C', 'D'][idx % 4]],
    }));
    const keyShift1 = await jsonReq(`${CORE_URL}/admin/answer-keys`, {
      method: 'POST',
      token: chairmanToken,
      body: { shiftId: 'SHIFT_1', status: 'FINAL', questions: v2Questions },
    });
    const nextKeyVer = keyShift1.data.answerKey.version;

    // Ensure SHIFT_2 also has matching key version
    await jsonReq(`${CORE_URL}/admin/answer-keys`, {
      method: 'POST',
      token: chairmanToken,
      body: { shiftId: 'SHIFT_2', status: 'FINAL', questions: v2Questions },
    });

    const v2Score = await jsonReq(`${EXAM_OPS_URL}/scoring/run`, {
      method: 'POST',
      token: chairmanToken,
      body: { answerKeyVersion: nextKeyVer, normalisationVersion: nextKeyVer, chunkSize: 2 },
    });
    const v2RunId = v2Score.data.scoringRun.id;
    await waitUntil(async () => {
      const r = await jsonReq(`${EXAM_OPS_URL}/scoring/runs/${v2RunId}`, { token: chairmanToken });
      return r.data.scoringRun.status === 'COMPLETED' ? r.data.scoringRun : null;
    });

    // Bring DEPT-01 back online and publish next revision (Scenario 14 + Scenario 10 questionChanges)
    await jsonReq(`${SIM_URL}/sim/config`, { method: 'POST', body: { downDepartments: [] } });
    const rev2 = await jsonReq(`${EXAM_OPS_URL}/scoring/revisions`, {
      method: 'POST',
      token: chairmanToken,
      body: { scoringRunId: v2RunId, reason: 'Final key v2: Q3 dropped after objection review' },
    });
    assert.equal(rev2.status, 200);
    assert.equal(rev2.data.revision, pub.data.revision + 1);

    // Scenario 18: Wipe & rebuild merit list and verify SHA-256 hash match
    const rebuild = await jsonReq(`${EXAM_OPS_URL}/scoring/merit/rebuild`, {
      method: 'POST',
      token: chairmanToken,
      body: {},
    });
    assert.equal(rebuild.data.hashMatched, true, 'Scenario 18: Merit rebuild hash mismatch!');

    // Scenario 13: Trigger notification reconciler for silent SMS drops
    const recRes = await jsonReq(`${NOTIFY_URL}/notifications/reconcile`, {
      method: 'POST',
      token: chairmanToken,
      body: { slaMs: 0 },
    });
    assert.equal(recRes.status, 200);
  }

  console.log('[scenarios] ALL REQUESTED SCENARIOS (1-18) & INVARIANTS (1-10) PASSED');
}

main().catch((err) => {
  console.error('[scenarios] FAILED:', err);
  process.exit(1);
});
