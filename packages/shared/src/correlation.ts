import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Role } from './types';

export interface RequestContext {
  correlationId: string;
  causationId?: string;
  actorId?: string;
  actorRole?: Role;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function getContext(): RequestContext {
  return (
    storage.getStore() ?? {
      correlationId: `corr-${crypto.randomUUID()}`,
    }
  );
}

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function updateContext(patch: Partial<RequestContext>): void {
  const store = storage.getStore();
  if (store) {
    Object.assign(store, patch);
  }
}

export function correlationMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const incomingCorr = req.header('x-correlation-id');
  const incomingCaus = req.header('x-causation-id');
  const correlationId =
    incomingCorr && incomingCorr.trim().length > 0
      ? incomingCorr.trim()
      : `corr-${crypto.randomUUID()}`;
  const causationId =
    incomingCaus && incomingCaus.trim().length > 0 ? incomingCaus.trim() : undefined;

  res.setHeader('X-Correlation-Id', correlationId);
  if (causationId) {
    res.setHeader('X-Causation-Id', causationId);
  }

  storage.run({ correlationId, causationId }, () => {
    next();
  });
}

export async function correlatedFetch(
  url: string,
  init: RequestInit = {}
): Promise<globalThis.Response> {
  const ctx = getContext();
  const headers = new Headers(init.headers);
  if (!headers.has('x-correlation-id')) {
    headers.set('x-correlation-id', ctx.correlationId);
  }
  if (ctx.causationId && !headers.has('x-causation-id')) {
    headers.set('x-causation-id', ctx.causationId);
  }
  const signal = init.signal ?? AbortSignal.timeout(5000);
  return fetch(url, { ...init, headers, signal });
}

