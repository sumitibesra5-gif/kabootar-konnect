import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { pool } from '../db/pool';

export interface AuthUser {
  id: string;
  username: string;
  email: string;
  role: 'user' | 'admin';
  mustChangePassword: boolean;
  jti: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

export interface JwtPayload {
  sub: string;
  username: string;
  role: 'user' | 'admin';
  jti: string;
}

export async function verifyBearerToken(token: string): Promise<AuthUser | null> {
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as JwtPayload;
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.role, u.must_change_password, u.is_banned, u.ban_reason, u.suspended_until, s.revoked_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_jti = $1 AND s.user_id = $2
       LIMIT 1`,
      [decoded.jti, decoded.sub],
    );

    if (!result.rowCount) return null;
    const row = result.rows[0];
    if (row.revoked_at) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) return null;
    if (row.is_banned) return null;
    if (row.suspended_until && new Date(row.suspended_until).getTime() > Date.now()) return null;

    return {
      id: row.id,
      username: row.username,
      email: row.email,
      role: row.role,
      mustChangePassword: row.must_change_password,
      jti: decoded.jti,
    };
  } catch {
    return null;
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication token is required.' });
    return;
  }
  const token = header.slice(7).trim();
  const user = await verifyBearerToken(token);
  if (!user) {
    res.status(401).json({ error: 'SESSION_INVALID', message: 'Session is invalid, expired, revoked, or account is suspended/banned.' });
    return;
  }
  req.authUser = user;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.authUser || req.authUser.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Administrator privileges are required.' });
    return;
  }
  if (req.authUser.mustChangePassword) {
    res.status(428).json({
      error: 'PASSWORD_CHANGE_REQUIRED',
      message: 'Initial administrator password must be changed before accessing admin controls.',
    });
    return;
  }
  next();
}
