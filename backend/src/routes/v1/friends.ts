import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { createNotification } from '../../services/notificationService';

export const friendsRouter = Router();

friendsRouter.get('/', requireAuth, async (req, res) => {
  const userId = req.authUser!.id;
  const friendsRes = await pool.query(
    `SELECT f.id AS friendship_id, f.status,
            CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END AS friend_id,
            u.username, u.avatar_url, u.is_online, u.current_activity, u.last_seen_at,
            (SELECT rm.room_id FROM room_members rm JOIN rooms r ON r.id = rm.room_id WHERE rm.user_id = u.id AND r.is_public = TRUE LIMIT 1) AS active_public_room_id
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
     WHERE (f.requester_id = $1 OR f.addressee_id = $1) AND f.status = 'accepted'
     ORDER BY u.is_online DESC, u.username ASC`,
    [userId],
  );

  const incomingRes = await pool.query(
    `SELECT f.id AS request_id, u.id AS user_id, u.username, u.avatar_url, f.created_at
     FROM friendships f
     JOIN users u ON u.id = f.requester_id
     WHERE f.addressee_id = $1 AND f.status = 'pending'
     ORDER BY f.created_at DESC`,
    [userId],
  );

  const blockedRes = await pool.query(
    `SELECT u.id AS user_id, u.username, b.created_at
     FROM user_blocks b
     JOIN users u ON u.id = b.blocked_id
     WHERE b.blocker_id = $1`,
    [userId],
  );

  res.json({
    friends: friendsRes.rows.map((f) => ({
      friendshipId: f.friendship_id,
      userId: f.friend_id,
      username: f.username,
      avatarUrl: f.avatar_url || null,
      isOnline: Boolean(f.is_online),
      currentActivity: f.current_activity || '',
      activePublicRoomId: f.active_public_room_id || null,
      lastSeenAt: f.last_seen_at,
    })),
    incomingRequests: incomingRes.rows,
    blockedUsers: blockedRes.rows,
  });
});

friendsRouter.get('/search', requireAuth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) {
    res.json({ users: [] });
    return;
  }
  const result = await pool.query(
    `SELECT id, username, avatar_url, is_online, bio
     FROM users
     WHERE id <> $1 AND is_banned = FALSE AND LOWER(username) LIKE LOWER($2)
     ORDER BY is_online DESC, username ASC
     LIMIT 25`,
    [req.authUser!.id, `%${q}%`],
  );
  res.json({
    users: result.rows.map((u) => ({
      userId: u.id,
      username: u.username,
      avatarUrl: u.avatar_url || null,
      isOnline: Boolean(u.is_online),
      bio: u.bio || '',
    })),
  });
});

friendsRouter.post('/request', requireAuth, async (req, res) => {
  const schema = z.object({ targetUserId: z.string().uuid().optional(), username: z.string().trim().optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || (!parsed.data.targetUserId && !parsed.data.username)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Provide targetUserId or username.' });
    return;
  }

  let targetId = parsed.data.targetUserId;
  if (!targetId && parsed.data.username) {
    const uRes = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [parsed.data.username]);
    if (!uRes.rowCount) {
      res.status(404).json({ error: 'USER_NOT_FOUND', message: 'User not found.' });
      return;
    }
    targetId = uRes.rows[0].id;
  }

  if (targetId === req.authUser!.id) {
    res.status(400).json({ error: 'INVALID_TARGET', message: 'Cannot send a friend request to yourself.' });
    return;
  }

  const blocked = await pool.query(
    'SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
    [req.authUser!.id, targetId],
  );
  if (blocked.rowCount) {
    res.status(403).json({ error: 'BLOCKED', message: 'Cannot send friend request due to user block.' });
    return;
  }

  const existing = await pool.query(
    `SELECT id, status FROM friendships
     WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)
     LIMIT 1`,
    [req.authUser!.id, targetId],
  );
  if (existing.rowCount) {
    res.status(409).json({ error: 'ALREADY_EXISTS', message: `Friendship status is already: ${existing.rows[0].status}.` });
    return;
  }

  const inserted = await pool.query(
    "INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [req.authUser!.id, targetId],
  );

  await createNotification(
    targetId!,
    'friend_request',
    'New Friend Request',
    `${req.authUser!.username} sent you a friend request.`,
    { requestId: inserted.rows[0].id, fromUserId: req.authUser!.id, fromUsername: req.authUser!.username },
  );

  res.status(201).json({ requestId: inserted.rows[0].id });
});

friendsRouter.post('/requests/:requestId/respond', requireAuth, async (req, res) => {
  const schema = z.object({ action: z.enum(['accept', 'reject']) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Action must be accept or reject.' });
    return;
  }

  const nextStatus = parsed.data.action === 'accept' ? 'accepted' : 'rejected';
  const updated = await pool.query(
    `UPDATE friendships SET status = $1, updated_at = NOW()
     WHERE id = $2 AND addressee_id = $3 AND status = 'pending'
     RETURNING requester_id`,
    [nextStatus, req.params.requestId, req.authUser!.id],
  );

  if (!updated.rowCount) {
    res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Pending friend request not found.' });
    return;
  }

  if (nextStatus === 'accepted') {
    await createNotification(
      updated.rows[0].requester_id,
      'friend_accepted',
      'Friend Request Accepted',
      `${req.authUser!.username} accepted your friend request.`,
      { friendUserId: req.authUser!.id, friendUsername: req.authUser!.username },
    );
  }
  res.json({ ok: true, status: nextStatus });
});

friendsRouter.delete('/:friendUserId', requireAuth, async (req, res) => {
  await pool.query(
    `DELETE FROM friendships
     WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)`,
    [req.authUser!.id, req.params.friendUserId],
  );
  res.json({ ok: true });
});

friendsRouter.post('/block/:targetUserId', requireAuth, async (req, res) => {
  const { targetUserId } = req.params;
  if (targetUserId === req.authUser!.id) {
    res.status(400).json({ error: 'INVALID_TARGET', message: 'Cannot block yourself.' });
    return;
  }
  await pool.query(
    'INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [req.authUser!.id, targetUserId],
  );
  await pool.query(
    'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
    [req.authUser!.id, targetUserId],
  );
  res.json({ ok: true });
});

friendsRouter.delete('/block/:targetUserId', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.authUser!.id, req.params.targetUserId]);
  res.json({ ok: true });
});
