import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { correlationMiddleware, getContext } from './correlation';
import { AppError } from './types';

export function logInfo(service: string, message: string, meta?: Record<string, unknown>) {
  const ctx = getContext();
  console.log(
    JSON.stringify({
      level: 'info',
      ts: new Date().toISOString(),
      service,
      correlationId: ctx.correlationId,
      message,
      ...(meta ?? {}),
    })
  );
}

export function logError(service: string, message: string, err?: unknown) {
  const ctx = getContext();
  console.error(
    JSON.stringify({
      level: 'error',
      ts: new Date().toISOString(),
      service,
      correlationId: ctx.correlationId,
      message,
      error: err instanceof Error ? err.message : String(err ?? ''),
    })
  );
}

export function createServiceApp(serviceName: string): Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '15mb' }));
  app.use(correlationMiddleware);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: serviceName, ts: new Date().toISOString() });
  });

  return app;
}

export function attachErrorHandler(app: Express, serviceName: string): void {
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
          correlationId: getContext().correlationId,
        },
      });
      return;
    }

    logError(serviceName, 'Unhandled request error', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Internal server error',
        correlationId: getContext().correlationId,
      },
    });
  });
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

