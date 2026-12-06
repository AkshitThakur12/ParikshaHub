export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  serviceName: process.env.SERVICE_NAME || 'parikshahub',
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://pariksha:pariksha_secret@localhost:5432/parikshahub',
  readDatabaseUrl:
    process.env.READ_DATABASE_URL ||
    process.env.DATABASE_URL ||
    'postgresql://pariksha:pariksha_secret@localhost:5432/parikshahub',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  minio: {
    endpoint: process.env.MINIO_ENDPOINT || 'http://localhost:9000',
    accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
    bucket: process.env.MINIO_BUCKET || 'parikshahub',
    region: process.env.MINIO_REGION || 'us-east-1',
  },
  jwtSecret: process.env.JWT_SECRET || 'dev-jwt-secret-change-in-prod',
  qrHmacSecret: process.env.QR_HMAC_SECRET || 'dev-qr-secret-change-in-prod',
  webhookMasterSecret:
    process.env.WEBHOOK_MASTER_SECRET || 'dev-webhook-secret-change-in-prod',
  ports: {
    coreApi: Number(process.env.CORE_API_PORT || 4001),
    allocationSvc: Number(process.env.ALLOCATION_SVC_PORT || 4002),
    examOpsSvc: Number(process.env.EXAM_OPS_SVC_PORT || 4003),
    resultReadSvc: Number(process.env.RESULT_READ_SVC_PORT || 4004),
    notifySvc: Number(process.env.NOTIFY_SVC_PORT || 4005),
    simulators: Number(process.env.SIMULATORS_PORT || 4006),
  },
  urls: {
    coreApi: process.env.CORE_API_URL || 'http://localhost:4001',
    allocationSvc: process.env.ALLOCATION_SVC_URL || 'http://localhost:4002',
    examOpsSvc: process.env.EXAM_OPS_SVC_URL || 'http://localhost:4003',
    resultReadSvc: process.env.RESULT_READ_SVC_URL || 'http://localhost:4004',
    notifySvc: process.env.NOTIFY_SVC_URL || 'http://localhost:4005',
    simulators: process.env.SIMULATORS_URL || 'http://localhost:4006',
  },
};

