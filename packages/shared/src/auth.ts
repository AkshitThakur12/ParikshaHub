import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config';
import { updateContext } from './correlation';
import { AppError, type Role } from './types';

export interface AuthUser {
  userId: string;
  email: string;
  name: string;
  role: Role;
  departmentId?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signAuthToken(user: AuthUser): string {
  return jwt.sign(user, config.jwtSecret, { expiresIn: '24h' });
}

export function verifyAuthToken(token: string): AuthUser {
  return jwt.verify(token, config.jwtSecret) as AuthUser;
}

export function authMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token'));
    return;
  }
  try {
    const token = header.slice(7).trim();
    const user = verifyAuthToken(token);
    req.user = user;
    updateContext({ actorId: user.userId, actorRole: user.role });
    next();
  } catch {
    next(new AppError(401, 'INVALID_TOKEN', 'Invalid or expired auth token'));
  }
}

export function optionalAuthMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const header = req.header('authorization');
  if (header && header.startsWith('Bearer ')) {
    try {
      const user = verifyAuthToken(header.slice(7).trim());
      req.user = user;
      updateContext({ actorId: user.userId, actorRole: user.role });
    } catch {
      // ignore optional token errors
    }
  }
  next();
}

export function requireRoles(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role ${req.user.role} cannot access this resource`
        )
      );
      return;
    }
    next();
  };
}

/**
 * Invariant 10 (Privacy): Candidates can NEVER view another candidate's personal
 * details, photo, admit card, or answer sheet.
 */
export function enforceCandidateOwnership(
  req: Request,
  targetCandidateId: string,
  elevatedRoles: Role[] = [
    'BOARD_CHAIRMAN',
    'CONTROLLER_OF_EXAMS',
    'FINANCE_OFFICER',
    'SCAN_HUB_OPERATOR',
    'HUMAN_REVIEWER',
    'HELPDESK',
  ]
): void {
  if (!req.user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  if (req.user.role === 'CANDIDATE') {
    if (req.user.userId !== targetCandidateId) {
      throw new AppError(
        403,
        'PRIVACY_VIOLATION',
        'Candidates may only access their own records'
      );
    }
    return;
  }
  if (!elevatedRoles.includes(req.user.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role ${req.user.role} is not permitted to inspect candidate details`
    );
  }
}

