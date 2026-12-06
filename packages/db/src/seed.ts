import { closePools, config, ensureBucket, putObject, sha256, withTransaction } from '@parikshahub/shared';
import { runMigrations } from './migrate';

const DISTRICTS = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  name: `District-${String(i + 1).padStart(2, '0')}`,
}));

const SHIFTS = [
  { id: 'SHIFT_1', code: 'DAY1-MORNING', date: '2026-12-20', start: '09:00', end: '11:00' },
  { id: 'SHIFT_2', code: 'DAY1-AFTERNOON', date: '2026-12-20', start: '14:00', end: '16:00' },
  { id: 'SHIFT_3', code: 'DAY2-MORNING', date: '2026-12-21', start: '09:00', end: '11:00' },
];

export const DEMO_USERS = [
  {
    id: 'user-chairman',
    email: 'chairman@pariksha.gov.in',
    name: 'Dr. Arvind Rao (Board Chairman)',
    role: 'BOARD_CHAIRMAN',
    departmentId: null,
  },
  {
    id: 'user-controller',
    email: 'controller@pariksha.gov.in',
    name: 'Meera Nair (Controller of Exams)',
    role: 'CONTROLLER_OF_EXAMS',
    departmentId: null,
  },
  {
    id: 'user-finance',
    email: 'finance@pariksha.gov.in',
    name: 'Rakesh Verma (Finance Officer)',
    role: 'FINANCE_OFFICER',
    departmentId: null,
  },
  {
    id: 'user-scanhub',
    email: 'scanhub@pariksha.gov.in',
    name: 'Suresh Iyer (Scan Hub Operator)',
    role: 'SCAN_HUB_OPERATOR',
    departmentId: null,
  },
  {
    id: 'user-reviewer',
    email: 'reviewer@pariksha.gov.in',
    name: 'Priya Menon (Human Reviewer)',
    role: 'HUMAN_REVIEWER',
    departmentId: null,
  },
  {
    id: 'user-dept-1',
    email: 'dept1@gov.in',
    name: 'PWD Recruiting Officer',
    role: 'RECRUITING_DEPARTMENT',
    departmentId: 'DEPT-01',
  },
  {
    id: 'user-helpdesk',
    email: 'helpdesk@pariksha.gov.in',
    name: 'Ananya Das (Helpdesk)',
    role: 'HELPDESK',
    departmentId: null,
  },
];

// Minimal 1x1 PNG placeholder so MinIO always has a valid photo for every seeded candidate
const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

export async function seedDatabase(candidateCount = 60): Promise<void> {
  await runMigrations();

  try {
    await ensureBucket(config.minio.bucket);
  } catch (err) {
    console.warn('[seed] MinIO not reachable yet, skipping photo upload:', (err as Error).message);
  }

  const demoPassHash = sha256('demo1234');

  await withTransaction(async (client) => {
    // 1. Shifts
    for (const s of SHIFTS) {
      await client.query(
        `INSERT INTO shifts (id, shift_code, exam_date, start_time, end_time)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [s.id, s.code, s.date, s.start, s.end]
      );
    }

    // 2. 450 Centres across 30 districts (15 centres per district, capacity 200-1200)
    for (let d = 1; d <= 30; d++) {
      const dist = DISTRICTS[d - 1];
      for (let c = 1; c <= 15; c++) {
        const idx = (d - 1) * 15 + c;
        const centreId = `CTR-${String(idx).padStart(3, '0')}`;
        const totalCap = 200 + ((idx * 73) % 1001); // 200..1200
        const gfCap = Math.max(20, Math.floor(totalCap * 0.25));
        const scribeCap = Math.max(10, Math.floor(totalCap * 0.08));

        await client.query(
          `INSERT INTO centres (id, code, name, district_id, district_name, total_capacity, ground_floor_capacity, scribe_capacity, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
           ON CONFLICT (id) DO NOTHING`,
          [
            centreId,
            centreId,
            `Govt Exam Centre ${idx} (${dist.name})`,
            dist.id,
            dist.name,
            totalCap,
            gfCap,
            scribeCap,
          ]
        );

        for (const s of SHIFTS) {
          await client.query(
            `INSERT INTO centre_shift_capacities
               (centre_id, shift_id, total_capacity, ground_floor_capacity, scribe_capacity)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (centre_id, shift_id) DO NOTHING`,
            [centreId, s.id, totalCap, gfCap, scribeCap]
          );
        }
      }
    }

    // 3. 40 Recruiting Departments
    for (let i = 1; i <= 40; i++) {
      const deptId = `DEPT-${String(i).padStart(2, '0')}`;
      await client.query(
        `INSERT INTO departments (id, name, webhook_url, hmac_secret, vacancy_count)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [
          deptId,
          `State Department ${String(i).padStart(2, '0')}`,
          `${config.urls.simulators}/sim/departments/${deptId}/webhook`,
          `dept-secret-${deptId}`,
          3,
        ]
      );
    }

    // 4. Staff / Role Demo Users
    for (const u of DEMO_USERS) {
      await client.query(
        `INSERT INTO users (id, email, name, role, password_hash, department_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [u.id, u.email, u.name, u.role, demoPassHash, u.departmentId]
      );
    }

    // 5. Demo Candidates
    for (let i = 1; i <= candidateCount; i++) {
      const candId = `CAND-${String(i).padStart(4, '0')}`;
      const email = i === 1 ? 'candidate1@pariksha.gov.in' : `candidate${i}@pariksha.gov.in`;
      const dobYear = 1995 + (i % 7);
      const dobMonth = String((i % 12) + 1).padStart(2, '0');
      const dobDay = String(((i * 3) % 28) + 1).padStart(2, '0');
      const needsGroundFloor = i % 7 === 0;
      const needsScribe = i % 15 === 0;
      const d1 = ((i - 1) % 30) + 1;
      const d2 = (d1 % 30) + 1;
      const d3 = (d2 % 30) + 1;
      const photoKey = `photos/${candId}/v1.png`;

      await client.query(
        `INSERT INTO users
           (id, email, name, role, password_hash, phone, date_of_birth, category,
            needs_ground_floor, needs_scribe, district_pref_1, district_pref_2, district_pref_3,
            photo_key, photo_version)
         VALUES ($1, $2, $3, 'CANDIDATE', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1)
         ON CONFLICT (id) DO NOTHING`,
        [
          candId,
          email,
          `Candidate ${String(i).padStart(4, '0')}`,
          demoPassHash,
          `+9198000${String(10000 + i).slice(-5)}`,
          `${dobYear}-${dobMonth}-${dobDay}`,
          i % 4 === 0 ? 'OBC' : i % 5 === 0 ? 'SC' : 'GENERAL',
          needsGroundFloor,
          needsScribe,
          d1,
          d2,
          d3,
          photoKey,
        ]
      );

      const feeWaived = i % 10 === 0;
      const paid = feeWaived || i <= Math.floor(candidateCount * 0.9);
      const appliedAt = new Date(Date.UTC(2026, 10, 1, 9, i, 0)).toISOString();

      await client.query(
        `INSERT INTO applications (id, candidate_id, applied_at, fee_waived, payment_status, status)
         VALUES ($1, $2, $3, $4, $5, 'SUBMITTED')
         ON CONFLICT (candidate_id) DO NOTHING`,
        [
          `APP-${candId}`,
          candId,
          appliedAt,
          feeWaived,
          feeWaived ? 'WAIVED' : paid ? 'CAPTURED' : 'PENDING',
        ]
      );

      if (paid) {
        await client.query(
          `INSERT INTO payment_transactions
             (id, idempotency_key, candidate_id, kind, amount_paise, status, gateway_ref)
           VALUES ($1, $2, $3, 'EXAM_FEE', $4, $5, $6)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            `PAY-${candId}`,
            `EXAM_FEE:${candId}`,
            candId,
            feeWaived ? 0 : 50000,
            feeWaived ? 'WAIVED' : 'CAPTURED',
            feeWaived ? 'WAIVER_RULE' : `GW-SEED-${candId}`,
          ]
        );
      }
    }

    // 6. Default Provisional Answer Keys (v1) for 20 questions across 3 shifts
    const baseQuestions = Array.from({ length: 20 }, (_, idx) => {
      const qNo = idx + 1;
      const options = ['A', 'B', 'C', 'D'];
      return {
        questionNo: qNo,
        type: 'SINGLE',
        validOptions: [options[idx % 4]],
      };
    });

    for (const s of SHIFTS) {
      await client.query(
        `INSERT INTO answer_keys (version, shift_id, status, questions, published_by)
         VALUES (1, $1, 'PROVISIONAL', $2::jsonb, 'user-controller')
         ON CONFLICT (version, shift_id) DO NOTHING`,
        [s.id, JSON.stringify(baseQuestions)]
      );
    }

    // 7. System settings defaults
    await client.query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES
         ('clock_offset_ms', '{"offsetMs": 0}'::jsonb, NOW()),
         ('announced_publication_time', '{"iso": "2026-12-25T10:00:00.000Z"}'::jsonb, NOW()),
         ('current_answer_key_version', '{"version": 1}'::jsonb, NOW())
       ON CONFLICT (key) DO NOTHING`
    );
  });

  // Upload placeholder photos to MinIO if available
  try {
    for (let i = 1; i <= Math.min(candidateCount, 60); i++) {
      const candId = `CAND-${String(i).padStart(4, '0')}`;
      await putObject(`photos/${candId}/v1.png`, PLACEHOLDER_PNG, 'image/png');
    }
  } catch {
    // Non-fatal when MinIO is offline
  }

  console.log(`[seed] Seeded 30 districts, 450 centres, 3 shifts, 40 departments, ${candidateCount} candidates`);
}

if (require.main === module) {
  const count = Number(process.env.SEED_CANDIDATES || 60);
  seedDatabase(count)
    .then(() => closePools())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[seed] Failed', err);
      process.exit(1);
    });
}

