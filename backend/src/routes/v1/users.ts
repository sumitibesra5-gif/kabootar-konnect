import { Router } from 'express';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { AI_PRESETS } from '../../services/aiConfigService';

export const usersRouter = Router();

usersRouter.get('/ai-presets', requireAuth, (_req, res) => {
  res.json({
    presets: AI_PRESETS.filter((p) => p.key !== 'custom_personality').map((p) => ({
      key: p.key,
      label: p.label,
      personality: p.personality,
    })),
  });
});

usersRouter.get('/:userId/profile', requireAuth, async (req, res) => {
  const userRes = await pool.query(
    `SELECT id, username, avatar_url, bio, is_online, current_activity, privacy_profile_visibility, privacy_online_status, created_at
     FROM users WHERE id = $1 AND is_banned = FALSE LIMIT 1`,
    [req.params.userId],
  );
  if (!userRes.rowCount) {
    res.status(404).json({ error: 'USER_NOT_FOUND', message: 'User not found.' });
    return;
  }
  const u = userRes.rows[0];
  const isSelf = u.id === req.authUser!.id;
  if (!isSelf && u.privacy_profile_visibility === 'private') {
    res.json({
      id: u.id,
      username: u.username,
      avatarUrl: u.avatar_url || null,
      isPrivate: true,
    });
    return;
  }

  const roomsRes = await pool.query(
    `SELECT r.id, r.name, r.game_type FROM room_members rm JOIN rooms r ON r.id = rm.room_id
     WHERE rm.user_id = $1 AND r.is_public = TRUE LIMIT 10`,
    [u.id],
  );
  const friendCountRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM friendships WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted'`,
    [u.id],
  );

  res.json({
    id: u.id,
    username: u.username,
    avatarUrl: u.avatar_url || null,
    bio: u.bio || '',
    isOnline: u.privacy_online_status || isSelf ? Boolean(u.is_online) : false,
    currentActivity: u.current_activity || '',
    createdAt: u.created_at,
    friendCount: Number(friendCountRes.rows[0]?.cnt || 0),
    publicRooms: roomsRes.rows,
  });
});
