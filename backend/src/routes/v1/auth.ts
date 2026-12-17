import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../../config';
import { pool, logSystem } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { revokeAndDisconnectUser } from '../../services/wsHub';
import { udpRelay } from '../../services/udpRelay';
import { hashToken } from '../../utils/crypto';

export const authRouter = Router();

const registerSchema = z.object({
  username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9_.-]+$/),
  email: z.string().trim().email().max(255),
  password: z.string().min(6).max(128),
  platform: z.enum(['android', 'windows', 'web']).optional().default('android'),
});

const loginSchema = z.object({
  usernameOrEmail: z.string().trim().min(1).max(255),
  password: z.string().min(1).max(128),
  platform: z.enum(['android', 'windows', 'web']).optional().default('android'),
});

async function issueSession(user: any, platform: string) {
  const jti = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days persistent login
  await pool.query(
    'INSERT INTO sessions (user_id, token_jti, device_platform, expires_at) VALUES ($1, $2, $3, $4)',
    [user.id, jti, platform, expiresAt],
  );
  const token = jwt.sign(
    { sub: user.id, username: user.username, role: user.role, jti },
    config.jwtSecret,
    { expiresIn: '30d' },
  );
  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      mustChangePassword: Boolean(user.must_change_password),
      avatarUrl: user.avatar_url || null,
      bio: user.bio || '',
      isOnline: Boolean(user.is_online),
      currentActivity: user.current_activity || '',
      privacyProfileVisibility: user.privacy_profile_visibility || 'public',
      privacyOnlineStatus: user.privacy_online_status !== false,
      createdAt: user.created_at,
    },
  };
}

authRouter.post('/register', async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid registration details.', details: parsed.error.flatten() });
    return;
  }
  const { username, email, password, platform } = parsed.data;
  if (username.toLowerCase() === 'mili') {
    res.status(400).json({ error: 'RESERVED_USERNAME', message: 'The username "mili" is reserved.' });
    return;
  }

  const existing = await pool.query(
    'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
    [username, email],
  );
  if (existing.rowCount) {
    res.status(409).json({ error: 'ALREADY_EXISTS', message: 'Username or email is already registered.' });
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const inserted = await pool.query(
    `INSERT INTO users (username, email, password_hash, role, must_change_password)
     VALUES ($1, $2, $3, 'user', FALSE)
     RETURNING *`,
    [username, email.toLowerCase(), passwordHash],
  );
  const session = await issueSession(inserted.rows[0], platform);
  await logSystem('info', 'auth', `New user registered: ${username}`, { platform });
  res.status(201).json(session);
});

authRouter.post('/login', async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Username/email and password are required.' });
    return;
  }
  const { usernameOrEmail, password, platform } = parsed.data;

  const userRes = await pool.query(
    'SELECT * FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1',
    [usernameOrEmail],
  );
  if (!userRes.rowCount) {
    res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid username/email or password.' });
    return;
  }

  const user = userRes.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid username/email or password.' });
    return;
  }

  if (user.is_banned) {
    res.status(403).json({
      error: 'ACCOUNT_BANNED',
      message: `Your account has been permanently banned. Reason: ${user.ban_reason || 'Policy violation'}`,
    });
    return;
  }

  if (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now()) {
    res.status(403).json({
      error: 'ACCOUNT_SUSPENDED',
      message: `Your account is suspended until ${new Date(user.suspended_until).toISOString()}. Reason: ${user.ban_reason || 'Policy violation'}`,
    });
    return;
  }

  const session = await issueSession(user, platform);
  res.json(session);
});

authRouter.post('/logout', requireAuth, async (req, res) => {
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE token_jti = $1', [req.authUser!.jti]);
  res.json({ ok: true });
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const userRes = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [req.authUser!.id]);
  if (!userRes.rowCount) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'User not found.' });
    return;
  }
  const u = userRes.rows[0];
  res.json({
    id: u.id,
    username: u.username,
    email: u.email,
    role: u.role,
    mustChangePassword: Boolean(u.must_change_password),
    avatarUrl: u.avatar_url || null,
    bio: u.bio || '',
    isOnline: Boolean(u.is_online),
    currentActivity: u.current_activity || '',
    privacyProfileVisibility: u.privacy_profile_visibility || 'public',
    privacyOnlineStatus: u.privacy_online_status !== false,
    createdAt: u.created_at,
  });
});

authRouter.post('/change-password', requireAuth, async (req, res) => {
  const schema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'New password must be at least 8 characters.' });
    return;
  }
  const userRes = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [req.authUser!.id]);
  const user = userRes.rows[0];
  const valid = await bcrypt.compare(parsed.data.currentPassword, user.password_hash);
  if (!valid) {
    res.status(401).json({ error: 'INVALID_PASSWORD', message: 'Current password is incorrect.' });
    return;
  }
  if (parsed.data.newPassword === 'mililovesme') {
    res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Please choose a new password different from the default setup password.' });
    return;
  }

  const nextHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await pool.query('UPDATE users SET password_hash = $1, must_change_password = FALSE WHERE id = $2', [nextHash, user.id]);
  res.json({ ok: true, mustChangePassword: false });
});

authRouter.post('/forgot-password', async (req, res) => {
  const schema = z.object({ email: z.string().trim().email() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid email is required.' });
    return;
  }
  const userRes = await pool.query('SELECT id, email FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [parsed.data.email]);
  if (userRes.rowCount) {
    const rawToken = crypto.randomBytes(20).toString('hex');
    const tokenHash = hashToken(rawToken);
    const expires = new Date(Date.now() + 30 * 60_000);
    await pool.query(
      'UPDATE users SET reset_token_hash = $1, reset_token_expires_at = $2 WHERE id = $3',
      [tokenHash, expires, userRes.rows[0].id],
    );
    await logSystem('info', 'auth', 'Password reset token generated', { userId: userRes.rows[0].id });
  }
  res.json({
    ok: true,
    message: 'If an account matches that email, a password reset code has been generated on the server.',
  });
});

authRouter.post('/reset-password', async (req, res) => {
  const schema = z.object({
    email: z.string().trim().email(),
    resetToken: z.string().trim().min(6),
    newPassword: z.string().min(8).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid email, reset token, and 8+ character password are required.' });
    return;
  }
  const tokenHash = hashToken(parsed.data.resetToken);
  const userRes = await pool.query(
    `SELECT id FROM users
     WHERE LOWER(email) = LOWER($1) AND reset_token_hash = $2 AND reset_token_expires_at > NOW()
     LIMIT 1`,
    [parsed.data.email, tokenHash],
  );
  if (!userRes.rowCount) {
    res.status(400).json({ error: 'INVALID_TOKEN', message: 'Reset token is invalid or expired.' });
    return;
  }
  const nextHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await pool.query(
    'UPDATE users SET password_hash = $1, must_change_password = FALSE, reset_token_hash = NULL, reset_token_expires_at = NULL WHERE id = $2',
    [nextHash, userRes.rows[0].id],
  );
  res.json({ ok: true });
});

authRouter.patch('/profile', requireAuth, async (req, res) => {
  const schema = z.object({
    bio: z.string().max(300).optional(),
    avatarUrl: z.string().max(150000).nullable().optional(),
    currentActivity: z.string().max(80).optional(),
    privacyProfileVisibility: z.enum(['public', 'friends', 'private']).optional(),
    privacyOnlineStatus: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid profile update payload.' });
    return;
  }

  const d = parsed.data;
  if (d.avatarUrl && !d.avatarUrl.startsWith('https://') && !d.avatarUrl.startsWith('http://') && !d.avatarUrl.startsWith('data:image/')) {
    res.status(400).json({ error: 'INVALID_AVATAR', message: 'Avatar must be an HTTP(S) URL or base64 image data URI.' });
    return;
  }

  const updated = await pool.query(
    `UPDATE users SET
      bio = COALESCE($1, bio),
      avatar_url = CASE WHEN $2::boolean THEN $3 ELSE avatar_url END,
      current_activity = COALESCE($4, current_activity),
      privacy_profile_visibility = COALESCE($5, privacy_profile_visibility),
      privacy_online_status = COALESCE($6, privacy_online_status)
     WHERE id = $7
     RETURNING *`,
    [
      d.bio ?? null,
      d.avatarUrl !== undefined,
      d.avatarUrl ?? null,
      d.currentActivity ?? null,
      d.privacyProfileVisibility ?? null,
      d.privacyOnlineStatus ?? null,
      req.authUser!.id,
    ],
  );

  const u = updated.rows[0];
  res.json({
    id: u.id,
    username: u.username,
    email: u.email,
    role: u.role,
    mustChangePassword: Boolean(u.must_change_password),
    avatarUrl: u.avatar_url || null,
    bio: u.bio || '',
    isOnline: Boolean(u.is_online),
    currentActivity: u.current_activity || '',
    privacyProfileVisibility: u.privacy_profile_visibility,
    privacyOnlineStatus: u.privacy_online_status,
    createdAt: u.created_at,
  });
});

authRouter.delete('/account', requireAuth, async (req, res) => {
  if (req.authUser!.username === 'mili') {
    res.status(400).json({ error: 'PROTECTED_ACCOUNT', message: 'Primary administrator account cannot be deleted.' });
    return;
  }
  const userId = req.authUser!.id;
  udpRelay.revokeUserFromAllRooms(userId);
  revokeAndDisconnectUser(userId, 'Account deleted by user');
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  res.json({ ok: true });
});
