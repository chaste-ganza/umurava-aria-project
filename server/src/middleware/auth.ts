import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AppError } from './error';
import { User } from '../features/auth/auth.model';

export interface AuthPayload {
  id: string;
  email: string;
  username: string;
  role: 'admin' | 'recruiter';
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

async function authenticate(req: Request, token: string | null) {
  if (!token) {
    throw new AppError('No token provided', 401);
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    // Startup refuses to boot without JWT_SECRET; this is a defensive guard only.
    throw new AppError('Authentication is not configured', 500);
  }

  let payload: AuthPayload;
  try {
    payload = jwt.verify(token, secret) as unknown as AuthPayload;
  } catch {
    throw new AppError('Invalid or expired token', 401);
  }

  if (!payload?.id || !mongoose.Types.ObjectId.isValid(payload.id)) {
    throw new AppError('Invalid or expired token', 401);
  }

  // The token alone is not enough: the account must still exist and be active.
  const user = await User.findById(payload.id).select('email username role isActive').lean();
  if (!user || !user.isActive) {
    throw new AppError('Invalid or expired token', 401);
  }

  req.user = {
    id: String(user._id),
    email: user.email,
    username: user.username,
    role: user.role,
  };
}

/** Standard authentication: `Authorization: Bearer <token>` header only. */
export async function auth(req: Request, _res: Response, next: NextFunction) {
  try {
    await authenticate(req, getBearerToken(req));
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Authentication for resources opened directly by the browser (e.g. a CV link in a new tab),
 * where no Authorization header can be set. Accepts the header or a `?token=` query parameter.
 * Use ONLY on such routes so tokens don't end up in URLs elsewhere.
 */
export async function authAllowQueryToken(req: Request, _res: Response, next: NextFunction) {
  try {
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    await authenticate(req, getBearerToken(req) ?? (queryToken || null));
    next();
  } catch (err) {
    next(err);
  }
}
