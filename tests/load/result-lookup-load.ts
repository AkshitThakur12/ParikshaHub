import autocannon from 'autocannon';

const CORE_URL = process.env.CORE_API_URL || 'http://localhost:4001';
const READ_URL = process.env.RESULT_READ_SVC_URL || 'http://localhost:4004';

async function main() {
  const loginRes = await fetch(`${CORE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'candidate1@pariksha.gov.in', demo: true }),
  });
  const { token } = (await loginRes.json()) as { token: string };

  console.log(`[loadtest] Running autocannon against ${READ_URL}/read/results/CAND-0001`);
  const result = await autocannon({
    url: `${READ_URL}/read/results/CAND-0001`,
    connections: 50,
    duration: 15,
    headers: {
      authorization: `Bearer ${token}`,
    },
  });

  console.log(autocannon.printResult(result));
}

main().catch((err) => {
  console.error('[loadtest] Failed:', err);
  process.exit(1);
});

