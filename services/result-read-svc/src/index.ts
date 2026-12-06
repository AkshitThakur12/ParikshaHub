import {
  AppError,
  ClockService,
  asyncHandler,
  attachErrorHandler,
  authMiddleware,
  config,
  createServiceApp,
  enforceCandidateOwnership,
  getObjectBuffer,
  getRedis,
  logInfo,
  readQuery,
  requireRoles,
  verifyQrToken,
} from '@parikshahub/shared';

const SERVICE = 'result-read-svc';
const app = createServiceApp(SERVICE);

// Public / Gatekeeper QR Verification (Invariant 8)
app.get(
  '/verify/qr',
  asyncHandler(async (req, res) => {
    const token = String(req.query.token || '');
    if (!token) {
      res.status(400).json({ valid: false, status: 'INVALID', reason: 'Missing token' });
      return;
    }

    const decoded = verifyQrToken(token);
    if (!decoded) {
      res.status(400).json({ valid: false, status: 'INVALID', reason: 'Invalid QR signature' });
      return;
    }

    const cardRes = await readQuery<{
      id: string;
      candidate_id: string;
      card_version: number;
      status: string;
      centre_id: string;
      shift_id: string;
      centre_active: boolean;
      alloc_status: string;
    }>(
      `SELECT ac.id, ac.candidate_id, ac.card_version, ac.status,
              sa.centre_id, sa.shift_id, c.is_active AS centre_active, sa.status AS alloc_status
       FROM admit_cards ac
       JOIN seat_allocations sa ON sa.id = ac.allocation_id
       JOIN centres c ON c.id = sa.centre_id
       WHERE ac.id = $1`,
      [decoded.admitCardId]
    );

    if ((cardRes.rowCount ?? 0) === 0) {
      res.json({ valid: false, status: 'INVALID', reason: 'Admit card not found' });
      return;
    }

    const card = cardRes.rows[0];
    if (card.status !== 'READY' || card.alloc_status !== 'ACTIVE' || !card.centre_active) {
      res.json({
        valid: false,
        status: 'INVALID',
        reason: `Card is ${card.status} (allocation=${card.alloc_status}, centreActive=${card.centre_active})`,
        admitCardId: card.id,
        cardVersion: card.card_version,
      });
      return;
    }

    res.json({
      valid: true,
      status: 'VALID',
      admitCardId: card.id,
      candidateId: card.candidate_id,
      cardVersion: card.card_version,
      centreId: card.centre_id,
      shiftId: card.shift_id,
    });
  })
);

// Live Admit Card Status (Scenario 6)
app.get(
  '/read/admit-card/:candidateId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.candidateId);
    enforceCandidateOwnership(req, candidateId);

    const cards = await readQuery(
      `SELECT ac.id, ac.candidate_id, ac.card_version, ac.status, ac.priority,
              ac.minio_key, ac.qr_token, ac.created_at, ac.updated_at,
              sa.centre_id, sa.shift_id, sa.seat_number, sa.is_ground_floor, sa.is_scribe,
              c.name AS centre_name, c.district_name
       FROM admit_cards ac
       JOIN seat_allocations sa ON sa.id = ac.allocation_id
       JOIN centres c ON c.id = sa.centre_id
       WHERE ac.candidate_id = $1
       ORDER BY ac.card_version DESC`,
      [candidateId]
    );

    const latest = cards.rows[0] ?? null;
    res.json({
      candidateId,
      latestCard: latest,
      history: cards.rows,
    });
  })
);

// Admit Card PDF Download (blocks SUPERSEDED / REVOKED immediately)
app.get(
  '/read/admit-card/:candidateId/pdf',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.candidateId);
    enforceCandidateOwnership(req, candidateId);

    const cardRes = await readQuery<{
      id: string;
      status: string;
      minio_key: string;
      card_version: number;
    }>(
      `SELECT id, status, minio_key, card_version
       FROM admit_cards
       WHERE candidate_id = $1
       ORDER BY card_version DESC
       LIMIT 1`,
      [candidateId]
    );

    if ((cardRes.rowCount ?? 0) === 0) {
      throw new AppError(404, 'ADMIT_CARD_NOT_FOUND', 'No admit card found for candidate');
    }
    const card = cardRes.rows[0];
    if (card.status === 'SUPERSEDED' || card.status === 'REVOKED') {
      throw new AppError(410, 'ADMIT_CARD_INVALID', `Admit card is ${card.status}`);
    }
    if (card.status !== 'READY') {
      throw new AppError(409, 'ADMIT_CARD_NOT_READY', `Admit card status is ${card.status}`);
    }

    const pdfBuf = await getObjectBuffer(card.minio_key);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="admit-card-${candidateId}-v${card.card_version}.pdf"`
    );
    res.send(pdfBuf);
  })
);

// Isolated Result Lookup (Scenario 12 + Invariant 6 + Invariant 10)
app.get(
  '/read/results/:candidateId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.candidateId);
    enforceCandidateOwnership(req, candidateId);

    // 1. Check Redis cache first (fast path even under peak load / scoring outage)
    const redis = getRedis();
    const cached = await redis.get(`read:result:${candidateId}`);
    if (cached) {
      const parsed = JSON.parse(cached) as { publishedAt?: string };
      const now = await ClockService.now();
      if (parsed.publishedAt && now.getTime() < Date.parse(parsed.publishedAt)) {
        // Still respect publication gate if cached early
        res.json({ published: false, result: null });
        return;
      }
      res.json({ published: true, source: 'redis-read-cache', result: parsed });
      return;
    }

    // 2. Fallback to isolated result_read_model table
    const rowRes = await readQuery<{ is_published: boolean; payload: unknown }>(
      `SELECT is_published, payload FROM result_read_model WHERE candidate_id = $1`,
      [candidateId]
    );
    if ((rowRes.rowCount ?? 0) === 0 || !rowRes.rows[0].is_published) {
      res.json({ published: false, result: null });
      return;
    }

    const payload = rowRes.rows[0].payload;
    await redis.set(`read:result:${candidateId}`, JSON.stringify(payload), 'EX', 3600);
    res.json({ published: true, source: 'postgres-read-model', result: payload });
  })
);

app.get(
  '/read/merit',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'RECRUITING_DEPARTMENT', 'HELPDESK'),
  asyncHandler(async (req, res) => {
    const revQuery = req.query.revision ? Number(req.query.revision) : null;
    const revRes = revQuery
      ? await readQuery(`SELECT * FROM merit_revisions WHERE revision = $1`, [revQuery])
      : await readQuery(`SELECT * FROM merit_revisions ORDER BY revision DESC LIMIT 1`);

    if ((revRes.rowCount ?? 0) === 0) {
      res.json({ revision: null, entries: [] });
      return;
    }
    const rev = revRes.rows[0];
    const entries = await readQuery(
      `SELECT ml.*, u.name
       FROM merit_list ml
       JOIN users u ON u.id = ml.candidate_id
       WHERE ml.revision = $1
       ORDER BY ml.rank ASC
       LIMIT 200`,
      [rev.revision]
    );
    res.json({ revision: rev, entries: entries.rows });
  })
);

attachErrorHandler(app, SERVICE);

app.listen(config.ports.resultReadSvc, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.resultReadSvc}`);
});

