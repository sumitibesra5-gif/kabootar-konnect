import { Router } from 'express';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';

export const notificationsRouter = Router();

notificationsRouter.get('/', requireAuth, async (req, res) => {
  const rows = await pool.query(
    'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
    [req.authUser!.id],
  );
  const unreadRes = await pool.query(
    'SELECT COUNT(*)::int AS cnt FROM notifications WHERE user_id = $1 AND is_read = FALSE',
    [req.authUser!.id],
  );
  res.json({
    notifications: rows.rows,
    unreadCount: Number(unreadRes.rows[0]?.cnt || 0),
  });
});

notificationsRouter.post('/read-all', requireAuth, async (req, res) => {
  await pool.query('UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND is_read = FALSE', [req.authUser!.id]);
  res.json({ ok: true });
});

notificationsRouter.post('/:id/read', requireAuth, async (req, res) => {
  await pool.query('UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2', [req.params.id, req.authUser!.id]);
  res.json({ ok: true });
});
