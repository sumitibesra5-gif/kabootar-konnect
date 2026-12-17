import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { broadcastToRoom } from '../../services/wsHub';

export const minecraftRouter = Router();

minecraftRouter.get('/rooms/:roomId/sessions', requireAuth, async (req, res) => {
  const member = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.authUser!.id]);
  if (!member.rowCount) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Join the room to inspect active Minecraft worlds.' });
    return;
  }
  const rows = await pool.query(
    `SELECT ms.id, ms.room_id, ms.host_user_id, ms.host_username, ms.world_name, ms.edition,
            host(ms.host_virtual_ip) AS host_virtual_ip, ms.port, ms.player_count, ms.max_players,
            ms.is_active, ms.updated_at, rm.latency_ms
     FROM minecraft_sessions ms
     LEFT JOIN room_members rm ON rm.room_id = ms.room_id AND rm.user_id = ms.host_user_id
     WHERE ms.room_id = $1 AND ms.is_active = TRUE
     ORDER BY ms.updated_at DESC`,
    [req.params.roomId],
  );
  res.json({ sessions: rows.rows });
});

minecraftRouter.post('/rooms/:roomId/host', requireAuth, async (req, res) => {
  const schema = z.object({
    worldName: z.string().trim().min(1).max(80),
    edition: z.enum(['java', 'bedrock']),
    port: z.number().int().min(1).max(65535),
    playerCount: z.number().int().min(1).max(100).optional().default(1),
    maxPlayers: z.number().int().min(1).max(100).optional().default(8),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid Minecraft world name, edition, and port are required.' });
    return;
  }

  const member = await pool.query(
    'SELECT host(virtual_ip) AS virtual_ip FROM room_members WHERE room_id = $1 AND user_id = $2',
    [req.params.roomId, req.authUser!.id],
  );
  if (!member.rowCount) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Join the room before hosting a Minecraft world.' });
    return;
  }

  const hostVirtualIp = member.rows[0].virtual_ip;
  const d = parsed.data;
  const upserted = await pool.query(
    `INSERT INTO minecraft_sessions (room_id, host_user_id, host_username, world_name, edition, host_virtual_ip, port, player_count, max_players, is_active, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::inet, $7, $8, $9, TRUE, NOW())
     ON CONFLICT (room_id, host_user_id, edition)
     DO UPDATE SET world_name = EXCLUDED.world_name, host_virtual_ip = EXCLUDED.host_virtual_ip, port = EXCLUDED.port,
                   player_count = EXCLUDED.player_count, max_players = EXCLUDED.max_players, is_active = TRUE, updated_at = NOW()
     RETURNING id, room_id, host_user_id, host_username, world_name, edition, host(host_virtual_ip) AS host_virtual_ip, port, player_count, max_players, is_active, updated_at`,
    [req.params.roomId, req.authUser!.id, req.authUser!.username, d.worldName, d.edition, hostVirtualIp, d.port, d.playerCount, d.maxPlayers],
  );

  await pool.query('UPDATE users SET current_activity = $1 WHERE id = $2', [
    `Hosting Minecraft ${d.edition === 'java' ? 'Java' : 'Bedrock'}: ${d.worldName}`,
    req.authUser!.id,
  ]);
  await broadcastToRoom(req.params.roomId, 'minecraft_sessions_updated', { roomId: req.params.roomId });
  res.json({ session: upserted.rows[0] });
});

minecraftRouter.delete('/rooms/:roomId/host/:edition', requireAuth, async (req, res) => {
  await pool.query(
    'UPDATE minecraft_sessions SET is_active = FALSE, updated_at = NOW() WHERE room_id = $1 AND host_user_id = $2 AND edition = $3',
    [req.params.roomId, req.authUser!.id, req.params.edition],
  );
  await pool.query("UPDATE users SET current_activity = '' WHERE id = $1", [req.authUser!.id]);
  await broadcastToRoom(req.params.roomId, 'minecraft_sessions_updated', { roomId: req.params.roomId });
  res.json({ ok: true });
});
