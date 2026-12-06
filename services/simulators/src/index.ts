import crypto from 'node:crypto';
import {
  asyncHandler,
  attachErrorHandler,
  config,
  correlatedFetch,
  createServiceApp,
  getRedis,
  logInfo,
  verifyDepartmentWebhook,
} from '@parikshahub/shared';

const SERVICE = 'simulators';
const app = createServiceApp(SERVICE);

interface SimConfig {
  paymentTimeout: boolean;
  paymentDuplicateWebhook: boolean;
  paymentConflictingPoll: boolean;
  smsRateLimitPerSec: number;
  smsSilentDropRate: number;
  whatsappDelayMs: number;
  downDepartments: string[];
}

const DEFAULT_CONFIG: SimConfig = {
  paymentTimeout: false,
  paymentDuplicateWebhook: false,
  paymentConflictingPoll: false,
  smsRateLimitPerSec: 100,
  smsSilentDropRate: 0.02,
  whatsappDelayMs: 150,
  downDepartments: [],
};

const SIM_CONFIG_KEY = 'sim:config';

async function getSimConfig(): Promise<SimConfig> {
  try {
    const raw = await getRedis().get(SIM_CONFIG_KEY);
    if (raw) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
    }
  } catch {
    // fallback
  }
  return { ...DEFAULT_CONFIG };
}

async function setSimConfig(patch: Partial<SimConfig>): Promise<SimConfig> {
  const next = { ...(await getSimConfig()), ...patch };
  await getRedis().set(SIM_CONFIG_KEY, JSON.stringify(next));
  return next;
}

// In-memory state for simulator inspection & token bucket
const gatewayPayments = new Map<string, { status: string; gatewayRef: string }>();
const smsLog: Array<{ deliveryId: string; to: string; dropped: boolean; ts: string }> = [];
const whatsappLog: Array<{ deliveryId: string; to: string; ts: string }> = [];
const deptWebhookLog: Array<{
  deptId: string;
  eventId: string;
  signatureValid: boolean;
  revision: number;
  receivedAt: string;
}> = [];

// Token bucket for SMS rate limit (100 msg/sec default)
let smsTokens = 100;
let lastRefillMs = Date.now();

function consumeSmsToken(ratePerSec: number): boolean {
  const now = Date.now();
  const elapsedSec = (now - lastRefillMs) / 1000;
  smsTokens = Math.min(ratePerSec, smsTokens + elapsedSec * ratePerSec);
  lastRefillMs = now;
  if (smsTokens >= 1) {
    smsTokens -= 1;
    return true;
  }
  return false;
}

// --- CHAOS / SIMULATOR CONFIGURATION ---

app.get(
  '/sim/config',
  asyncHandler(async (_req, res) => {
    res.json({ config: await getSimConfig() });
  })
);

app.post(
  '/sim/config',
  asyncHandler(async (req, res) => {
    const updated = await setSimConfig(req.body ?? {});
    res.json({ config: updated });
  })
);

app.post(
  '/sim/reset',
  asyncHandler(async (_req, res) => {
    const cfg = await setSimConfig(DEFAULT_CONFIG);
    gatewayPayments.clear();
    smsLog.length = 0;
    whatsappLog.length = 0;
    deptWebhookLog.length = 0;
    res.json({ config: cfg, reset: true });
  })
);

// --- PAYMENT GATEWAY SIMULATOR (Scenario 1) ---

app.post(
  '/sim/payments/charge',
  asyncHandler(async (req, res) => {
    const cfg = await getSimConfig();
    const { txId, forceOutcome } = req.body as {
      txId: string;
      forceOutcome?: 'CAPTURED' | 'FAILED' | 'TIMEOUT';
    };

    if (forceOutcome === 'TIMEOUT' || cfg.paymentTimeout) {
      gatewayPayments.set(txId, { status: 'CAPTURED', gatewayRef: `GW-DELAYED-${txId}` });
      res.status(504).json({ status: 'PENDING', error: 'Simulated gateway timeout' });
      return;
    }

    const status = forceOutcome === 'FAILED' ? 'FAILED' : 'CAPTURED';
    const gatewayRef = `GW-${crypto.randomUUID().slice(0, 8)}`;
    gatewayPayments.set(txId, { status, gatewayRef });

    if (cfg.paymentDuplicateWebhook) {
      // Fire two duplicate webhooks asynchronously
      setTimeout(() => {
        correlatedFetch(`${config.urls.coreApi}/payments/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txId, status, gatewayRef, webhookId: `wh-1-${txId}` }),
        }).catch(() => {});
        correlatedFetch(`${config.urls.coreApi}/payments/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txId, status, gatewayRef, webhookId: `wh-2-${txId}` }),
        }).catch(() => {});
      }, 50);
    }

    res.json({ txId, status, gatewayRef });
  })
);

app.get(
  '/sim/payments/status/:txId',
  asyncHandler(async (req, res) => {
    const cfg = await getSimConfig();
    const txId = String(req.params.txId);
    const entry = gatewayPayments.get(txId) ?? {
      status: 'CAPTURED',
      gatewayRef: `GW-POLL-${txId}`,
    };

    if (cfg.paymentConflictingPoll) {
      res.json({
        txId,
        status: entry.status === 'CAPTURED' ? 'FAILED' : 'CAPTURED',
        gatewayRef: entry.gatewayRef,
        conflicting: true,
      });
      return;
    }

    res.json({ txId, ...entry });
  })
);

app.post(
  '/sim/payments/fire-late-webhook',
  asyncHandler(async (req, res) => {
    const { txId, status, gatewayRef } = req.body as {
      txId: string;
      status: 'CAPTURED' | 'FAILED' | 'REFUNDED';
      gatewayRef?: string;
    };
    const r = await correlatedFetch(`${config.urls.coreApi}/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        txId,
        status,
        gatewayRef: gatewayRef || `GW-LATE-${txId}`,
        webhookId: `wh-late-${Date.now()}`,
      }),
    });
    const body = await r.json();
    res.json({ forwardedStatus: r.status, coreApiResponse: body });
  })
);

// --- SMS & WHATSAPP SIMULATORS (Scenario 13) ---

app.post(
  '/sim/sms/send',
  asyncHandler(async (req, res) => {
    const cfg = await getSimConfig();
    if (!consumeSmsToken(cfg.smsRateLimitPerSec)) {
      res.status(429).json({ error: 'SMS rate limit exceeded (100/sec)' });
      return;
    }

    const { deliveryId, to, forceDrop } = req.body as {
      deliveryId: string;
      to: string;
      forceDrop?: boolean;
    };

    const dropped = Boolean(forceDrop) || Math.random() < cfg.smsSilentDropRate;
    smsLog.push({ deliveryId, to, dropped, ts: new Date().toISOString() });

    // Silent drop: returns 202 Accepted WITHOUT ever sending a delivery receipt!
    if (!dropped) {
      setTimeout(() => {
        correlatedFetch(`${config.urls.notifySvc}/notifications/sms/receipt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deliveryId, status: 'DELIVERED' }),
        }).catch(() => {});
      }, 100);
    }

    res.status(202).json({
      accepted: true,
      providerMsgId: `SMS-${crypto.randomUUID().slice(0, 8)}`,
    });
  })
);

app.post(
  '/sim/whatsapp/send',
  asyncHandler(async (req, res) => {
    const cfg = await getSimConfig();
    const { deliveryId, to } = req.body as { deliveryId: string; to: string };
    whatsappLog.push({ deliveryId, to, ts: new Date().toISOString() });

    setTimeout(() => {
      correlatedFetch(`${config.urls.notifySvc}/notifications/whatsapp/receipt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deliveryId, status: 'DELIVERED' }),
      }).catch(() => {});
    }, cfg.whatsappDelayMs);

    res.status(202).json({
      accepted: true,
      providerMsgId: `WA-${crypto.randomUUID().slice(0, 8)}`,
    });
  })
);

// --- 40 DEPARTMENT WEBHOOK RECEIVERS (Scenario 14) ---

app.post(
  '/sim/departments/:deptId/webhook',
  asyncHandler(async (req, res) => {
    const cfg = await getSimConfig();
    const deptId = String(req.params.deptId);

    if (cfg.downDepartments.includes(deptId) || cfg.downDepartments.includes('*')) {
      res.status(503).json({ error: `Department ${deptId} endpoint is currently down` });
      return;
    }

    const sig = req.header('x-signature') || '';
    const ts = req.header('x-timestamp') || '';
    const eventId = req.header('x-event-id') || '';
    const rawBody = JSON.stringify(req.body);
    const secret = `dept-secret-${deptId}`;

    const signatureValid = verifyDepartmentWebhook(rawBody, ts, eventId, sig, secret);
    if (!signatureValid) {
      res.status(401).json({ error: 'Invalid HMAC signature' });
      return;
    }

    deptWebhookLog.push({
      deptId,
      eventId,
      signatureValid,
      revision: Number(req.body?.revision ?? 0),
      receivedAt: new Date().toISOString(),
    });

    res.json({ received: true, deptId, eventId, signatureValid });
  })
);

app.get(
  '/sim/logs',
  asyncHandler(async (_req, res) => {
    res.json({
      smsCount: smsLog.length,
      smsSilentDrops: smsLog.filter((s) => s.dropped).length,
      whatsappCount: whatsappLog.length,
      deptWebhookCount: deptWebhookLog.length,
      recentSms: smsLog.slice(-20),
      recentWhatsapp: whatsappLog.slice(-20),
      recentDeptWebhooks: deptWebhookLog.slice(-40),
    });
  })
);

attachErrorHandler(app, SERVICE);

app.listen(config.ports.simulators, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.simulators}`);
});

