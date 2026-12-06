import React, { useEffect, useState } from 'react';
import { API_URLS, apiCall, type DemoUser } from './api';

type Tab = 'CANDIDATE' | 'OPS' | 'REVIEW' | 'CHAOS';

function statusPillClass(status?: string | null): string {
  const s = String(status || '').toUpperCase();
  if (['READY', 'CAPTURED', 'WAIVED', 'VALID', 'DELIVERED', 'COMPLETED', 'ACTIVE', 'RESOLVED', 'REFUNDED'].includes(s)) {
    return 'pill pill-green';
  }
  if (['QUEUED', 'GENERATING', 'PENDING', 'RUNNING', 'RETRYING', 'SUBMITTED', 'FALLBACK_TRIGGERED'].includes(s)) {
    return 'pill pill-amber';
  }
  if (['SUPERSEDED', 'REVOKED', 'INVALID', 'FAILED', 'ABSENT_CONFLICT', 'CANCELLED'].includes(s)) {
    return 'pill pill-red';
  }
  if (['PRIORITY', 'ACCEPTED'].includes(s)) {
    return 'pill pill-blue';
  }
  return 'pill pill-gray';
}

export function App() {
  const [demoUsers, setDemoUsers] = useState<DemoUser[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<DemoUser | null>(null);
  const [tab, setTab] = useState<Tab>('CANDIDATE');
  const [lastLog, setLastLog] = useState<string>('System ready. Select an action above.');
  const [lastCorrId, setLastCorrId] = useState<string>('');
  const [showRawJson, setShowRawJson] = useState<boolean>(false);

  // Shared Ops state
  const [clockNow, setClockNow] = useState<string>('');
  const [pubStatus, setPubStatus] = useState<Record<string, any> | null>(null);
  const [queues, setQueues] = useState<Array<{ queue: string; counts: Record<string, number> }>>([]);
  const [outboxPending, setOutboxPending] = useState<number>(0);

  // Candidate state
  const [candData, setCandData] = useState<Record<string, any> | null>(null);
  const [candResult, setCandResult] = useState<Record<string, any> | null>(null);
  const [candNotifs, setCandNotifs] = useState<Array<Record<string, any>>>([]);
  const [qrInput, setQrInput] = useState<string>('');
  const [qrVerifyOut, setQrVerifyOut] = useState<Record<string, any> | null>(null);

  // Ops inputs & data
  const [cancelCentreId, setCancelCentreId] = useState<string>('CTR-001');
  const [scoringRunId, setScoringRunId] = useState<string>('');
  const [revisionReason, setRevisionReason] = useState<string>('Fixed Shift-2 normalization mean');
  const [traceId, setTraceId] = useState<string>('');
  const [traceData, setTraceData] = useState<Record<string, any> | null>(null);
  const [revisions, setRevisions] = useState<Array<Record<string, any>>>([]);
  const [deptDeliveries, setDeptDeliveries] = useState<Array<Record<string, any>>>([]);

  // Review & Quarantine state
  const [reviews, setReviews] = useState<Array<Record<string, any>>>([]);
  const [quarantine, setQuarantine] = useState<Array<Record<string, any>>>([]);

  // Simulator state
  const [simCfg, setSimCfg] = useState<Record<string, any>>({});
  const [simLogs, setSimLogs] = useState<Record<string, any> | null>(null);

  const record = (label: string, res: { ok: boolean; status: number; data: unknown; correlationId: string | null }) => {
    if (res.correlationId) setLastCorrId(res.correlationId);
    setLastLog(
      `[${res.status}] ${label} (X-Correlation-Id: ${res.correlationId || '-'})\n${JSON.stringify(res.data, null, 2)}`
    );
  };

  useEffect(() => {
    apiCall<{ users: DemoUser[] }>(API_URLS.core, '/auth/demo-users').then((r) => {
      if (r.ok && r.data.users) {
        setDemoUsers(r.data.users);
        const preferred = r.data.users.find((u) => u.id === 'CAND-0001') || r.data.users[0];
        if (preferred) void loginAs(preferred);
      }
    });
    void refreshClock();
  }, []);

  async function loginAs(u: DemoUser) {
    const res = await apiCall<{ token: string; user: DemoUser }>(API_URLS.core, '/auth/login', {
      method: 'POST',
      body: { email: u.email, demo: true },
    });
    if (res.ok) {
      const nextToken = res.data.token;
      setToken(nextToken);
      setCurrentUser(u);
      const nextTab: Tab =
        u.role === 'CANDIDATE' ? 'CANDIDATE' : u.role === 'HUMAN_REVIEWER' ? 'REVIEW' : 'OPS';
      setTab(nextTab);
      record(`Logged in as ${u.email}`, res);
      if (nextTab === 'CANDIDATE') {
        void loadCandidateView(nextToken, u);
      } else if (nextTab === 'OPS') {
        void loadOpsView(nextToken);
      } else if (nextTab === 'REVIEW') {
        void loadReviewView(nextToken);
      }
    }
  }

  async function refreshClock() {
    const [r, p] = await Promise.all([
      apiCall<{ now: string }>(API_URLS.core, '/admin/clock'),
      apiCall<Record<string, any>>(API_URLS.core, '/admin/publication'),
    ]);
    if (r.ok) setClockNow(r.data.now);
    if (p.ok) setPubStatus(p.data);
  }

  async function loadCandidateView(tok = token, usr = currentUser) {
    if (!tok || !usr) return;
    const cId = usr.role === 'CANDIDATE' ? usr.id : 'CAND-0001';
    const [profile, resLookup, notifs] = await Promise.all([
      apiCall<Record<string, any>>(API_URLS.core, `/candidates/${cId}`, { token: tok }),
      apiCall<Record<string, any>>(API_URLS.read, `/read/results/${cId}`, { token: tok }),
      apiCall<{ deliveries: Array<Record<string, any>> }>(
        API_URLS.notify,
        `/notifications/candidate/${cId}`,
        { token: tok }
      ),
    ]);
    if (profile.ok) {
      setCandData(profile.data);
      const latestQr = profile.data.admitCards?.[0]?.qr_token;
      if (latestQr && !qrInput) setQrInput(latestQr);
    }
    if (resLookup.ok) setCandResult(resLookup.data);
    if (notifs.ok) setCandNotifs(notifs.data.deliveries || []);
    record(`Loaded candidate ${cId}`, profile);
  }

  async function loadOpsView(tok = token) {
    if (!tok) return;
    await refreshClock();
    const [qRes, revRes, deptRes] = await Promise.all([
      apiCall<{ queues: Array<{ queue: string; counts: Record<string, number> }>; outboxPending: number }>(
        API_URLS.core,
        '/admin/queues',
        { token: tok }
      ),
      apiCall<{ revisions: Array<Record<string, any>> }>(
        API_URLS.examOps,
        '/scoring/revisions',
        { token: tok }
      ),
      apiCall<{ deliveries: Array<Record<string, any>> }>(
        API_URLS.notify,
        '/notifications/departments',
        { token: tok }
      ),
    ]);
    if (qRes.ok) {
      setQueues(qRes.data.queues || []);
      setOutboxPending(qRes.data.outboxPending || 0);
    }
    if (revRes.ok) setRevisions(revRes.data.revisions || []);
    if (deptRes.ok) setDeptDeliveries(deptRes.data.deliveries || []);
  }

  async function loadReviewView(tok = token) {
    if (!tok) return;
    const [r1, r2] = await Promise.all([
      apiCall<{ items: Array<Record<string, any>> }>(API_URLS.examOps, '/scans/human-review', { token: tok }),
      apiCall<{ quarantined: Array<Record<string, any>> }>(API_URLS.examOps, '/scans/quarantine', { token: tok }),
    ]);
    if (r1.ok) setReviews(r1.data.items || []);
    if (r2.ok) setQuarantine(r2.data.quarantined || []);
  }

  async function loadChaosView() {
    const [c, l] = await Promise.all([
      apiCall<{ config: Record<string, any> }>(API_URLS.sim, '/sim/config'),
      apiCall<Record<string, any>>(API_URLS.sim, '/sim/logs'),
    ]);
    if (c.ok) setSimCfg(c.data.config || {});
    if (l.ok) setSimLogs(l.data);
  }

  const candProfile = candData?.candidate;
  const activeAlloc = candData?.activeAllocation;
  const admitCards: Array<Record<string, any>> = candData?.admitCards || [];
  const latestCard = admitCards[0] || null;
  const payments: Array<Record<string, any>> = candData?.payments || [];
  const publishedRes = candResult?.published ? candResult.result : null;

  return (
    <div>
      <header className="topbar">
        <div className="topbar-inner">
          <div>
            <div className="brand-title">
              ParikshaHub
              <span className="brand-badge">Exam Lifecycle Platform</span>
            </div>
            <div className="brand-sub">
              Outbox-Backed Distributed Workflows · Deterministic Allocation · Isolated Read Model
            </div>
          </div>

          <div className="topbar-controls">
            <div className="clock-pill">
              Virtual Clock:{' '}
              <strong>{clockNow ? new Date(clockNow).toUTCString().replace('GMT', 'UTC') : 'loading...'}</strong>
            </div>
            <select
              className="role-select"
              value={currentUser?.id || ''}
              onChange={(e) => {
                const found = demoUsers.find((u) => u.id === e.target.value);
                if (found) void loginAs(found);
              }}
            >
              {demoUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.role} — {u.email}
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>

      <main className="container">
        <nav className="nav-tabs">
          <button
            className={`nav-tab ${tab === 'CANDIDATE' ? 'active' : ''}`}
            onClick={() => {
              setTab('CANDIDATE');
              void loadCandidateView();
            }}
          >
            Candidate Portal
          </button>
          <button
            className={`nav-tab ${tab === 'OPS' ? 'active' : ''}`}
            onClick={() => {
              setTab('OPS');
              void loadOpsView();
            }}
          >
            Board &amp; Controller Ops
          </button>
          <button
            className={`nav-tab ${tab === 'REVIEW' ? 'active' : ''}`}
            onClick={() => {
              setTab('REVIEW');
              void loadReviewView();
            }}
          >
            Human Review &amp; Quarantine
          </button>
          <button
            className={`nav-tab ${tab === 'CHAOS' ? 'active' : ''}`}
            onClick={() => {
              setTab('CHAOS');
              void loadChaosView();
            }}
          >
            Simulators &amp; Chaos
          </button>
        </nav>

        {/* TAB 1: CANDIDATE PORTAL */}
        {tab === 'CANDIDATE' && (
          <div>
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Candidate &amp; Fee Status</div>
                <div className="kpi-value">
                  {candProfile?.id || 'CAND-0001'}{' '}
                  <span className={statusPillClass(candProfile?.payment_status)}>
                    {candProfile?.payment_status || 'LOADING'}
                  </span>
                </div>
                <div className="kpi-sub">
                  {candProfile?.name || 'Candidate'} · {candProfile?.category || 'GENERAL'}
                </div>
              </div>

              <div className="kpi-card">
                <div className="kpi-label">Assigned Centre &amp; Shift</div>
                <div className="kpi-value">{activeAlloc ? activeAlloc.centre_id : 'Unassigned'}</div>
                <div className="kpi-sub">
                  {activeAlloc
                    ? `${activeAlloc.shift_code} · Seat #${activeAlloc.seat_number}${activeAlloc.is_ground_floor ? ' · Ground Floor' : ''}`
                    : 'Run Seat Allocation in Ops'}
                </div>
              </div>

              <div className="kpi-card">
                <div className="kpi-label">Latest Admit Card</div>
                <div className="kpi-value">
                  {latestCard ? `v${latestCard.card_version}` : 'None'}{' '}
                  {latestCard && (
                    <span className={statusPillClass(latestCard.status)}>{latestCard.status}</span>
                  )}
                </div>
                <div className="kpi-sub">
                  {latestCard?.priority ? 'Priority Queue Issued' : 'Standard Bulk Queue'}
                </div>
              </div>

              <div className="kpi-card">
                <div className="kpi-label">Official Result (Rev {publishedRes?.revision ?? '-'})</div>
                <div className="kpi-value">
                  {publishedRes ? `${publishedRes.normalisedScore} pts` : 'Not Published'}
                </div>
                <div className="kpi-sub">
                  {publishedRes
                    ? `Rank #${publishedRes.rank} · ${publishedRes.selectedDepartment || 'Waitlist'}`
                    : 'Gated until publication time & 100% scoring'}
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Candidate Actions</h3>
                <button className="btn btn-primary btn-sm" onClick={() => void loadCandidateView()}>
                  Refresh Profile &amp; Result
                </button>
              </div>
              <div className="btn-row">
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const cId = currentUser?.role === 'CANDIDATE' ? currentUser.id : 'CAND-0001';
                    const r = await apiCall(API_URLS.core, '/payments/exam-fee', {
                      method: 'POST',
                      token,
                      body: { candidateId: cId },
                    });
                    record('Pay Exam Fee', r);
                    void loadCandidateView();
                  }}
                >
                  Pay Exam Fee
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const cId = currentUser?.role === 'CANDIDATE' ? currentUser.id : 'CAND-0001';
                    const r = await apiCall(API_URLS.core, `/candidates/${cId}/photo`, {
                      method: 'POST',
                      token,
                      body: {
                        photoBase64:
                          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
                      },
                    });
                    record('Update Photo (Priority Admit Card)', r);
                    setTimeout(() => void loadCandidateView(), 500);
                  }}
                >
                  Update Photo (Priority Queue)
                </button>
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    const cId = currentUser?.role === 'CANDIDATE' ? currentUser.id : 'CAND-0001';
                    const res = await fetch(`${API_URLS.read}/read/admit-card/${cId}/pdf`, {
                      headers: token ? { authorization: `Bearer ${token}` } : {},
                    });
                    if (!res.ok) {
                      const txt = await res.text();
                      setLastLog(`[${res.status}] Admit Card PDF\n${txt}`);
                      return;
                    }
                    const blob = await res.blob();
                    window.open(URL.createObjectURL(blob), '_blank');
                  }}
                >
                  Download Admit Card PDF
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const cId = currentUser?.role === 'CANDIDATE' ? currentUser.id : 'CAND-0001';
                    const r = await apiCall(API_URLS.core, '/objections', {
                      method: 'POST',
                      token,
                      body: {
                        candidateId: cId,
                        shiftId: 'SHIFT_1',
                        questionNo: 3,
                        claimedAnswer: 'B',
                        reason: 'Key discrepancy',
                      },
                    });
                    record('Submit Objection (Q3)', r);
                  }}
                >
                  Raise Objection (Q3)
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Live Exam Gate QR Verification (Invariant 8)</h3>
                <div className="btn-row">
                  {latestCard && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => setQrInput(latestCard.qr_token)}
                    >
                      Fill Latest QR (v{latestCard.card_version})
                    </button>
                  )}
                  {admitCards.find((c) => c.status === 'SUPERSEDED' || c.status === 'REVOKED') && (
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={() => {
                        const old = admitCards.find(
                          (c) => c.status === 'SUPERSEDED' || c.status === 'REVOKED'
                        );
                        if (old) setQrInput(old.qr_token);
                      }}
                    >
                      Fill Old Invalid QR
                    </button>
                  )}
                </div>
              </div>
              <div className="btn-row">
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 260 }}
                  placeholder="Paste QR token to verify live status at exam gate..."
                  value={qrInput}
                  onChange={(e) => setQrInput(e.target.value)}
                />
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    const r = await apiCall<Record<string, any>>(
                      API_URLS.read,
                      `/verify/qr?token=${encodeURIComponent(qrInput)}`
                    );
                    setQrVerifyOut(r.data);
                    record('Verify QR', r);
                  }}
                >
                  Verify QR Token
                </button>
              </div>
              {qrVerifyOut && (
                <div className={`banner ${qrVerifyOut.valid ? 'banner-ok' : 'banner-err'}`}>
                  <strong>{qrVerifyOut.status}:</strong>{' '}
                  {qrVerifyOut.valid
                    ? `Admit Card ${qrVerifyOut.admitCardId} (v${qrVerifyOut.cardVersion}) for ${qrVerifyOut.candidateId} at ${qrVerifyOut.centreId} / ${qrVerifyOut.shiftId}`
                    : qrVerifyOut.reason}
                </div>
              )}
            </div>

            <div className="grid-2">
              <div className="card">
                <h3 className="card-title" style={{ marginBottom: 10 }}>
                  Admit Card Versions ({admitCards.length})
                </h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Version</th>
                        <th>Status</th>
                        <th>Queue</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {admitCards.map((c) => (
                        <tr key={c.id}>
                          <td className="mono">v{c.card_version}</td>
                          <td>
                            <span className={statusPillClass(c.status)}>{c.status}</span>
                          </td>
                          <td>{c.priority ? 'Priority' : 'Bulk'}</td>
                          <td>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => setQrInput(c.qr_token)}
                            >
                              Use QR
                            </button>
                          </td>
                        </tr>
                      ))}
                      {admitCards.length === 0 && (
                        <tr>
                          <td colSpan={4} style={{ color: '#64748b' }}>
                            No admit cards issued yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="card">
                <h3 className="card-title" style={{ marginBottom: 10 }}>
                  Payment &amp; Refund Ledger ({payments.length})
                </h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Kind</th>
                        <th>Amount</th>
                        <th>Status</th>
                        <th>Gateway Ref</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={p.id}>
                          <td>{p.kind}</td>
                          <td>₹{(Number(p.amount_paise) / 100).toFixed(2)}</td>
                          <td>
                            <span className={statusPillClass(p.status)}>{p.status}</span>
                          </td>
                          <td className="mono">{p.gateway_ref || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {publishedRes && (
              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">
                    Score Traceability &amp; Revision Diff (Revision {publishedRes.revision})
                  </h3>
                  <span className="pill pill-green">Source: {candResult?.source || 'read-model'}</span>
                </div>
                <div style={{ fontSize: 13, marginBottom: 10, color: '#334155' }}>
                  <strong>Raw Score:</strong> {publishedRes.rawScore} |{' '}
                  <strong>Normalised Score:</strong> {publishedRes.normalisedScore} |{' '}
                  <strong>Answer Key:</strong> v{publishedRes.traceability?.answer_key_version} |{' '}
                  <strong>Norm:</strong> v{publishedRes.traceability?.normalisation_version} |{' '}
                  <strong>Sheet SHA-256:</strong>{' '}
                  <span className="mono">
                    {String(publishedRes.traceability?.sheet_image_hash || '').slice(0, 14)}...
                  </span>
                </div>

                {publishedRes.revisionDiff && (
                  <div className="banner banner-ok" style={{ marginBottom: 12 }}>
                    <strong>Revision Reason:</strong> {publishedRes.revisionDiff.reason || publishedRes.reason} ·{' '}
                    Raw: {publishedRes.revisionDiff.oldRawScore} → {publishedRes.revisionDiff.newRawScore} ·{' '}
                    Normalised: {publishedRes.revisionDiff.oldNormalisedScore} →{' '}
                    {publishedRes.revisionDiff.newNormalisedScore} · Rank: #
                    {publishedRes.revisionDiff.oldRank} → #{publishedRes.revisionDiff.newRank}
                    {Array.isArray(publishedRes.revisionDiff.questionChanges) &&
                      publishedRes.revisionDiff.questionChanges.length > 0 && (
                        <div style={{ marginTop: 6 }}>
                          {publishedRes.revisionDiff.questionChanges.map((qc: any) => (
                            <div key={qc.questionNo} className="mono">
                              Q{qc.questionNo}: {qc.oldOutcome} ({qc.oldMarks}) → {qc.newOutcome} ({qc.newMarks})
                            </div>
                          ))}
                        </div>
                      )}
                  </div>
                )}

                <h4 style={{ margin: '10px 0 6px', fontSize: 13 }}>Notification Deliveries ({candNotifs.length})</h4>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Channel</th>
                        <th>Event</th>
                        <th>Status</th>
                        <th>Message</th>
                      </tr>
                    </thead>
                    <tbody>
                      {candNotifs.map((n) => (
                        <tr key={n.id}>
                          <td>{n.channel}</td>
                          <td className="mono">{n.event_type}</td>
                          <td>
                            <span className={statusPillClass(n.status)}>{n.status}</span>
                          </td>
                          <td>{n.payload?.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: BOARD & CONTROLLER OPS */}
        {tab === 'OPS' && (
          <div>
            {pubStatus && (
              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-label">Publication Time Gate</div>
                  <div className="kpi-value">
                    <span className={pubStatus.timeReached ? 'pill pill-green' : 'pill pill-amber'}>
                      {pubStatus.timeReached ? 'OPEN' : 'LOCKED'}
                    </span>
                  </div>
                  <div className="kpi-sub">Target: {String(pubStatus.announcedPublicationTime)}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Human Review Gate</div>
                  <div className="kpi-value">{pubStatus.pendingHumanReviewCount} Pending</div>
                  <div className="kpi-sub">Must be 0 before official publish</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Unscored Active Sheets</div>
                  <div className="kpi-value">{pubStatus.unscoredActiveSheetsCount}</div>
                  <div className="kpi-sub">Must be 0 before official publish</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Outbox Relay Backlog</div>
                  <div className="kpi-value">{outboxPending}</div>
                  <div className="kpi-sub">Postgres outbox_events pending</div>
                </div>
              </div>
            )}

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Workflow Controls</h3>
                <button className="btn btn-primary btn-sm" onClick={() => void loadOpsView()}>
                  Refresh Ops State
                </button>
              </div>

              <div className="btn-row" style={{ marginBottom: 10 }}>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.core, '/admin/clock', {
                      method: 'POST',
                      token,
                      body: { action: 'ADVANCE_MS', deltaMs: 3600 * 1000 },
                    });
                    record('Clock +1h', r);
                    void refreshClock();
                  }}
                >
                  Clock +1 Hour
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.core, '/admin/clock', {
                      method: 'POST',
                      token,
                      body: { action: 'SET_TIME', targetIso: '2026-12-25T10:05:00.000Z' },
                    });
                    record('Jump to Publication Time', r);
                    void refreshClock();
                  }}
                >
                  Jump to Publication Time
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.alloc, '/allocations/run', {
                      method: 'POST',
                      token,
                      body: {},
                    });
                    record('Run Seat Allocation', r);
                  }}
                >
                  Run Seat Allocation
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.examOps, '/admit-cards/bulk', {
                      method: 'POST',
                      token,
                      body: {},
                    });
                    record('Queue Bulk Admit Cards', r);
                  }}
                >
                  Queue Bulk Admit Cards
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const validImg =
                      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
                    const r = await apiCall(API_URLS.examOps, '/scans/batch', {
                      method: 'POST',
                      token,
                      body: {
                        batchId: `UI-BATCH-${Date.now()}`,
                        sheets: [
                          {
                            candidateId: 'CAND-0001',
                            shiftId: 'SHIFT_1',
                            imageBase64: validImg,
                            responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D' },
                            confidence: 0.99,
                          },
                          {
                            candidateId: 'CAND-0002',
                            shiftId: 'SHIFT_2',
                            imageBase64: validImg,
                            responses: { '1': 'A', '2': 'B' },
                            confidence: 0.45,
                          },
                          {
                            candidateId: 'CAND-0003',
                            shiftId: 'SHIFT_1',
                            imageBase64: 'CORRUPT',
                            corrupt: true,
                          },
                        ],
                      },
                    });
                    record('Ingest Sample OMR Batch', r);
                  }}
                >
                  Ingest Sample OMR Batch
                </button>
              </div>

              <div className="btn-row" style={{ marginBottom: 10 }}>
                <input
                  className="input"
                  style={{ width: 120 }}
                  value={cancelCentreId}
                  onChange={(e) => setCancelCentreId(e.target.value)}
                />
                <button
                  className="btn btn-danger"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.alloc, '/allocations/centre-cancel', {
                      method: 'POST',
                      token,
                      body: { centreId: cancelCentreId, reason: 'Emergency centre cancellation' },
                    });
                    record(`Cancel Centre ${cancelCentreId}`, r);
                  }}
                >
                  Cancel Centre &amp; Reallocate
                </button>

                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    const r = await apiCall<{ scoringRun: { id: string } }>(
                      API_URLS.examOps,
                      '/scoring/run',
                      { method: 'POST', token, body: { answerKeyVersion: 1, normalisationVersion: 1 } }
                    );
                    if (r.ok && r.data.scoringRun?.id) setScoringRunId(r.data.scoringRun.id);
                    record('Start Scoring Run', r);
                  }}
                >
                  Start Scoring Run
                </button>
                <input
                  className="input"
                  style={{ width: 150 }}
                  placeholder="Scoring Run ID"
                  value={scoringRunId}
                  onChange={(e) => setScoringRunId(e.target.value)}
                />
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.examOps, '/scoring/publish', {
                      method: 'POST',
                      token,
                      body: { scoringRunId, enforceTimeGate: true },
                    });
                    record('Publish Results', r);
                    void loadOpsView();
                  }}
                >
                  Publish Results
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.examOps, '/scoring/merit/rebuild', {
                      method: 'POST',
                      token,
                      body: {},
                    });
                    record('Merit Rebuild & Hash Verify', r);
                  }}
                >
                  Rebuild Merit &amp; Verify Hash
                </button>
              </div>

              <div className="btn-row">
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 240 }}
                  value={revisionReason}
                  onChange={(e) => setRevisionReason(e.target.value)}
                />
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.examOps, '/scoring/revisions', {
                      method: 'POST',
                      token,
                      body: { scoringRunId, reason: revisionReason },
                    });
                    record('Publish Auditable Revision', r);
                    void loadOpsView();
                  }}
                >
                  Publish Post-Pub Revision
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Live BullMQ Queues</h3>
              </div>
              <div className="queue-grid">
                {queues.map((q) => (
                  <div className="queue-box" key={q.queue}>
                    <div className="queue-name">{q.queue}</div>
                    <div className="queue-metrics">
                      <span>wait: <strong>{q.counts.wait ?? 0}</strong></span>
                      <span>active: <strong>{q.counts.active ?? 0}</strong></span>
                      <span>done: <strong>{q.counts.completed ?? 0}</strong></span>
                      <span>fail: <strong>{q.counts.failed ?? 0}</strong></span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid-2">
              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">Correlation ID End-to-End Tracer</h3>
                </div>
                <div className="btn-row" style={{ marginBottom: 12 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Correlation ID (auto-filled from last action)"
                    value={traceId || lastCorrId}
                    onChange={(e) => setTraceId(e.target.value)}
                  />
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      const id = traceId || lastCorrId;
                      const r = await apiCall<Record<string, any>>(
                        API_URLS.core,
                        `/admin/trace/${id}`,
                        { token }
                      );
                      if (r.ok) setTraceData(r.data);
                      record(`Trace ${id}`, r);
                    }}
                  >
                    Trace
                  </button>
                </div>

                {traceData ? (
                  <div style={{ maxHeight: 280, overflow: 'auto' }}>
                    {(traceData.auditLogs || []).map((a: any) => (
                      <div key={a.id} className="timeline-item">
                        <div style={{ fontSize: 12.5, fontWeight: 700 }}>
                          {a.action} <span className="pill pill-gray">{a.actor_role}</span>
                        </div>
                        <div className="mono" style={{ color: '#64748b' }}>
                          {a.entity_type}:{a.entity_id} · {new Date(a.created_at).toLocaleTimeString()}
                        </div>
                      </div>
                    ))}
                    {(traceData.outboxEvents || []).map((e: any) => (
                      <div key={e.event_id} className="timeline-item">
                        <div style={{ fontSize: 12.5, fontWeight: 700 }}>
                          Outbox: {e.event_type} v{e.schema_version}{' '}
                          <span className={statusPillClass(e.published_at ? 'DELIVERED' : 'QUEUED')}>
                            {e.published_at ? 'RELAYED' : 'PENDING'}
                          </span>
                        </div>
                        <div className="mono" style={{ color: '#64748b' }}>
                          queue={e.target_queue}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: '#64748b' }}>
                    Click Trace to view every database audit log and outbox event sharing an X-Correlation-Id.
                  </div>
                )}
              </div>

              <div className="card">
                <h3 className="card-title" style={{ marginBottom: 10 }}>
                  Published Merit Revisions ({revisions.length}) &amp; Dept Webhooks ({deptDeliveries.length})
                </h3>
                <div className="table-wrap" style={{ maxHeight: 280, overflow: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Rev</th>
                        <th>Reason</th>
                        <th>Changed</th>
                        <th>Hash</th>
                      </tr>
                    </thead>
                    <tbody>
                      {revisions.map((rev) => (
                        <tr key={rev.revision}>
                          <td><strong>R{rev.revision}</strong></td>
                          <td>{rev.reason}</td>
                          <td>{rev.diff_summary?.changedCount ?? 0}</td>
                          <td className="mono">{String(rev.merit_hash || '').slice(0, 12)}...</td>
                        </tr>
                      ))}
                      {revisions.length === 0 && (
                        <tr>
                          <td colSpan={4} style={{ color: '#64748b' }}>
                            No merit revisions published yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: HUMAN REVIEW & QUARANTINE */}
        {tab === 'REVIEW' && (
          <div className="grid-2">
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Unreadable OMR Human Review Queue ({reviews.length})</h3>
                <button className="btn btn-primary btn-sm" onClick={() => void loadReviewView()}>
                  Refresh
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Candidate</th>
                      <th>Shift</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reviews.map((item) => (
                      <tr key={item.id}>
                        <td><strong>{item.candidate_id}</strong></td>
                        <td className="mono">{item.shift_id}</td>
                        <td>
                          <span className={statusPillClass(item.status)}>{item.status}</span>
                        </td>
                        <td>
                          {item.status === 'PENDING' ? (
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={async () => {
                                const r = await apiCall(
                                  API_URLS.examOps,
                                  `/scans/human-review/${item.id}/resolve`,
                                  {
                                    method: 'POST',
                                    token,
                                    body: { responses: { '1': 'A', '2': 'B', '3': 'C', '4': 'D' } },
                                  }
                                );
                                record(`Resolved ${item.id}`, r);
                                void loadReviewView();
                              }}
                            >
                              Verify &amp; Resolve
                            </button>
                          ) : (
                            <span style={{ color: '#64748b' }}>Resolved</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Quarantined Corrupt Sheets ({quarantine.length})</h3>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Batch</th>
                      <th>Candidate</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quarantine.map((q) => (
                      <tr key={q.id}>
                        <td className="mono">{q.batch_id}</td>
                        <td>{q.candidate_id || '-'}</td>
                        <td style={{ color: '#dc2626' }}>{q.error_message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: SIMULATORS & CHAOS */}
        {tab === 'CHAOS' && (
          <div>
            {simLogs && (
              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-label">SMS Sent</div>
                  <div className="kpi-value">{simLogs.smsCount ?? 0}</div>
                  <div className="kpi-sub">100 msg/sec token bucket</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">SMS Silent Drops</div>
                  <div className="kpi-value">{simLogs.smsSilentDrops ?? 0}</div>
                  <div className="kpi-sub">Drop rate: {String(simCfg.smsSilentDropRate ?? 0.02)}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">WhatsApp Fallbacks</div>
                  <div className="kpi-value">{simLogs.whatsappCount ?? 0}</div>
                  <div className="kpi-sub">Triggered by reconciler</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Verified Dept Webhooks</div>
                  <div className="kpi-value">{simLogs.deptWebhookCount ?? 0}</div>
                  <div className="kpi-sub">HMAC-SHA256 verified</div>
                </div>
              </div>
            )}

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Fault Injection Switches</h3>
                <button className="btn btn-primary btn-sm" onClick={() => void loadChaosView()}>
                  Refresh Simulator State
                </button>
              </div>
              <div className="btn-row">
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.sim, '/sim/config', {
                      method: 'POST',
                      body: { paymentTimeout: !simCfg.paymentTimeout },
                    });
                    record('Toggle Payment Timeout', r);
                    void loadChaosView();
                  }}
                >
                  Payment Timeout: <strong>{String(Boolean(simCfg.paymentTimeout))}</strong>
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.sim, '/sim/config', {
                      method: 'POST',
                      body: { smsSilentDropRate: simCfg.smsSilentDropRate === 0.02 ? 0.5 : 0.02 },
                    });
                    record('Toggle SMS Drop Rate', r);
                    void loadChaosView();
                  }}
                >
                  SMS Drop Rate: <strong>{String(simCfg.smsSilentDropRate ?? 0.02)}</strong>
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={async () => {
                    const down =
                      Array.isArray(simCfg.downDepartments) && simCfg.downDepartments.length > 0
                        ? []
                        : ['DEPT-01'];
                    const r = await apiCall(API_URLS.sim, '/sim/config', {
                      method: 'POST',
                      body: { downDepartments: down },
                    });
                    record('Toggle DEPT-01 Downtime', r);
                    void loadChaosView();
                  }}
                >
                  DEPT-01 Endpoint:{' '}
                  <strong>
                    {Array.isArray(simCfg.downDepartments) && simCfg.downDepartments.length > 0
                      ? 'DOWN (503)'
                      : 'UP'}
                  </strong>
                </button>
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    const r = await apiCall(API_URLS.notify, '/notifications/reconcile', {
                      method: 'POST',
                      token,
                      body: { slaMs: 1000 },
                    });
                    record('Run SMS -> WhatsApp Reconciler', r);
                    void loadChaosView();
                  }}
                >
                  Run SMS → WhatsApp Reconciler
                </button>
              </div>
            </div>
          </div>
        )}

        {/* COLLAPSIBLE RAW API INSPECTOR */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: showRawJson ? 10 : 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              API Activity Console{' '}
              {lastCorrId && <span className="pill pill-blue mono">corr={lastCorrId}</span>}
            </div>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setShowRawJson((v) => !v)}
            >
              {showRawJson ? 'Hide Raw JSON' : 'Show Raw JSON'}
            </button>
          </div>
          {showRawJson && <pre className="console-box">{lastLog}</pre>}
        </div>
      </main>
    </div>
  );
}
