import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAdmin, requireAuth } from '../../middleware/auth';
import {
  AI_PRESETS,
  getActiveAiConfig,
  getAiConfigVersions,
  restoreAiConfigVersion,
  saveNewAiConfigVersion,
} from '../../services/aiConfigService';
import { createNotification } from '../../services/notificationService';
import { runPlaygroundTest } from '../../services/openRouterService';
import { udpRelay } from '../../services/udpRelay';
import { broadcastToRoom, getOnlineUserIds, revokeAndDisconnectUser } from '../../services/wsHub';

export const adminRouter = Router();

adminRouter.use(requireAuth, requireAdmin);

adminRouter.get('/analytics', async (_req, res) => {
  const [usersCnt, bannedCnt, roomsCnt, vpnCnt, reportsCnt, aiToday] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS cnt FROM users'),
    pool.query('SELECT COUNT(*)::int AS cnt FROM users WHERE is_banned = TRUE'),
    pool.query('SELECT COUNT(*)::int AS cnt FROM rooms'),
    pool.query('SELECT COUNT(*)::int AS cnt FROM room_members WHERE vpn_connected = TRUE'),
    pool.query("SELECT COUNT(*)::int AS cnt FROM message_reports WHERE status = 'open'"),
    pool.query(
      `SELECT COUNT(*)::int AS requests, COALESCE(SUM(prompt_tokens + completion_tokens), 0)::int AS tokens
       FROM ai_usage_logs WHERE created_at >= NOW() - INTERVAL '24 hours'`,
    ),
  ]);

  const activeAi = await getActiveAiConfig();
  res.json({
    totalUsers: Number(usersCnt.rows[0].cnt),
    onlineUsers: getOnlineUserIds().length,
    bannedUsers: Number(bannedCnt.rows[0].cnt),
    totalRooms: Number(roomsCnt.rows[0].cnt),
    activeVpnSessions: Number(vpnCnt.rows[0].cnt),
    openReports: Number(reportsCnt.rows[0].cnt),
    aiRequests24h: Number(aiToday.rows[0].requests),
    aiTokens24h: Number(aiToday.rows[0].tokens),
    activeAiPreset: activeAi.presetKey,
    activeAiModel: activeAi.modelId,
    udpRelay: udpRelay.getStats(),
  });
});

adminRouter.get('/users', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const rows = q
    ? await pool.query(
        `SELECT id, username, email, role, is_online, is_banned, ban_reason, suspended_until, created_at, last_seen_at
         FROM users WHERE LOWER(username) LIKE LOWER($1) OR LOWER(email) LIKE LOWER($1)
         ORDER BY created_at DESC LIMIT 100`,
        [`%${q}%`],
      )
    : await pool.query(
        `SELECT id, username, email, role, is_online, is_banned, ban_reason, suspended_until, created_at, last_seen_at
         FROM users ORDER BY created_at DESC LIMIT 100`,
      );
  res.json({ users: rows.rows });
});

adminRouter.post('/users/:userId/ban', async (req, res) => {
  const schema = z.object({
    reason: z.string().trim().min(2).max(300),
    durationHours: z.number().int().min(1).max(87600).optional().nullable(), // null => permanent ban
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Ban reason is required.' });
    return;
  }

  const { userId } = req.params;
  if (userId === req.authUser!.id) {
    res.status(400).json({ error: 'INVALID_TARGET', message: 'Cannot ban yourself.' });
    return;
  }

  const targetRes = await pool.query('SELECT username, role FROM users WHERE id = $1 LIMIT 1', [userId]);
  if (!targetRes.rowCount) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'User not found.' });
    return;
  }
  if (targetRes.rows[0].role === 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot ban an administrator account.' });
    return;
  }

  const isPermanent = !parsed.data.durationHours;
  const suspendedUntil = isPermanent ? null : new Date(Date.now() + parsed.data.durationHours! * 3600_000);

  const client = await pool.connect();
  let affectedRooms: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE users SET is_banned = $1, ban_reason = $2, suspended_until = $3, is_online = FALSE WHERE id = $4',
      [isPermanent, parsed.data.reason, suspendedUntil, userId],
    );
    await client.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    const rooms = await client.query('DELETE FROM room_members WHERE user_id = $1 RETURNING room_id', [userId]);
    affectedRooms = rooms.rows.map((r) => r.room_id);
    await client.query('UPDATE minecraft_sessions SET is_active = FALSE WHERE host_user_id = $1', [userId]);
    await client.query(
      'INSERT INTO audit_logs (actor_id, action, target_type, target_id, details_json) VALUES ($1, $2, $3, $4, $5)',
      [
        req.authUser!.id,
        isPermanent ? 'user_banned_permanent' : 'user_suspended_temp',
        'user',
        userId,
        JSON.stringify({ reason: parsed.data.reason, suspendedUntil }),
      ],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  udpRelay.revokeUserFromAllRooms(userId);
  await createNotification(
    userId,
    'account_ban',
    isPermanent ? 'Account Banned' : 'Account Suspended',
    `Your account access was restricted: ${parsed.data.reason}`,
    { isPermanent, suspendedUntil },
  );
  revokeAndDisconnectUser(userId, parsed.data.reason);
  for (const roomId of affectedRooms) {
    await broadcastToRoom(roomId, 'vpn_mesh_updated', { roomId });
  }

  res.json({ ok: true, isPermanent, suspendedUntil });
});

adminRouter.post('/users/:userId/unban', async (req, res) => {
  await pool.query(
    'UPDATE users SET is_banned = FALSE, ban_reason = NULL, suspended_until = NULL WHERE id = $1',
    [req.params.userId],
  );
  await pool.query(
    'INSERT INTO audit_logs (actor_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
    [req.authUser!.id, 'user_unbanned', 'user', req.params.userId],
  );
  res.json({ ok: true });
});

adminRouter.get('/rooms', async (_req, res) => {
  const rows = await pool.query(
    `SELECT r.id, r.code, r.name, r.game_type, r.category, r.is_public, r.max_players, r.subnet_octet, r.ai_preset_key,
            u.username AS owner_username, COUNT(rm.user_id)::int AS member_count, r.created_at
     FROM rooms r
     JOIN users u ON u.id = r.owner_id
     LEFT JOIN room_members rm ON rm.room_id = r.id
     GROUP BY r.id, u.username
     ORDER BY r.created_at DESC`,
  );
  res.json({ rooms: rows.rows });
});

adminRouter.delete('/rooms/:roomId', async (req, res) => {
  const members = await pool.query('SELECT user_id FROM room_members WHERE room_id = $1', [req.params.roomId]);
  for (const m of members.rows) {
    udpRelay.revokePeer(req.params.roomId, m.user_id);
  }
  await broadcastToRoom(req.params.roomId, 'room_deleted', { roomId: req.params.roomId });
  await pool.query('DELETE FROM rooms WHERE id = $1', [req.params.roomId]);
  await pool.query(
    'INSERT INTO audit_logs (actor_id, action, target_type, target_id) VALUES ($1, $2, $3, $4)',
    [req.authUser!.id, 'room_deleted_admin', 'room', req.params.roomId],
  );
  res.json({ ok: true });
});

adminRouter.get('/vpn-sessions', async (_req, res) => {
  const rows = await pool.query(
    `SELECT rm.room_id, r.name AS room_name, rm.user_id, u.username, host(rm.virtual_ip) AS virtual_ip,
            rm.public_endpoint, rm.relay_only, rm.vpn_connected, rm.latency_ms, rm.last_heartbeat_at
     FROM room_members rm
     JOIN rooms r ON r.id = rm.room_id
     JOIN users u ON u.id = rm.user_id
     ORDER BY rm.last_heartbeat_at DESC`,
  );
  res.json({ sessions: rows.rows });
});

adminRouter.get('/reports', async (_req, res) => {
  const rows = await pool.query(
    `SELECT mr.id, mr.reason, mr.status, mr.created_at,
            m.id AS message_id, m.content AS message_content, m.sender_username, m.channel_type,
            u.username AS reporter_username
     FROM message_reports mr
     JOIN messages m ON m.id = mr.message_id
     JOIN users u ON u.id = mr.reporter_id
     ORDER BY mr.created_at DESC LIMIT 100`,
  );
  res.json({ reports: rows.rows });
});

adminRouter.post('/reports/:reportId/resolve', async (req, res) => {
  const schema = z.object({ action: z.enum(['dismiss', 'delete_message']) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid action.' });
    return;
  }
  const rep = await pool.query(
    "UPDATE message_reports SET status = 'resolved', reviewed_by = $1 WHERE id = $2 RETURNING message_id",
    [req.authUser!.id, req.params.reportId],
  );
  if (rep.rowCount && parsed.data.action === 'delete_message') {
    await pool.query('UPDATE messages SET deleted_at = NOW() WHERE id = $1', [rep.rows[0].message_id]);
  }
  await pool.query(
    'INSERT INTO audit_logs (actor_id, action, target_type, target_id, details_json) VALUES ($1, $2, $3, $4, $5)',
    [req.authUser!.id, 'report_resolved', 'report', req.params.reportId, JSON.stringify({ action: parsed.data.action })],
  );
  res.json({ ok: true });
});

adminRouter.get('/ai/presets', (_req, res) => {
  res.json({ presets: AI_PRESETS });
});

adminRouter.get('/ai/config', async (_req, res) => {
  const configRecord = await getActiveAiConfig();
  res.json({ config: configRecord });
});

adminRouter.put('/ai/config', async (req, res) => {
  const schema = z.object({
    aiName: z.string().trim().min(1).max(32).optional(),
    presetKey: z.string().trim().max(40).optional(),
    personality: z.string().trim().max(300).optional(),
    tone: z.string().trim().max(32).optional(),
    communicationStyle: z.string().trim().max(32).optional(),
    formalityLevel: z.number().int().min(0).max(100).optional(),
    friendliness: z.number().int().min(0).max(100).optional(),
    humorLevel: z.number().int().min(0).max(100).optional(),
    sarcasmLevel: z.number().int().min(0).max(100).optional(),
    creativity: z.number().int().min(0).max(100).optional(),
    responseLength: z.enum(['short', 'balanced', 'detailed']).optional(),
    preferredLanguage: z.string().trim().max(32).optional(),
    technicalEmphasis: z.number().int().min(0).max(100).optional(),
    emojiUsage: z.enum(['none', 'minimal', 'moderate', 'expressive']).optional(),
    markdownUsage: z.boolean().optional(),
    customSystemPrompt: z.string().max(4000).optional(),
    customInstructionsEnabled: z.boolean().optional(),
    allowNonGaming: z.boolean().optional(),
    participateGeneral: z.boolean().optional(),
    respondOnlyWhenMentioned: z.boolean().optional(),
    allowTechnicalExplanations: z.boolean().optional(),
    terminologyLevel: z.enum(['simple', 'adaptive', 'advanced']).optional(),
    openrouterApiKey: z.string().max(300).optional(),
    modelId: z.string().trim().min(2).max(128).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(50).max(4096).optional(),
    topP: z.number().min(0.05).max(1).optional(),
    aiEnabled: z.boolean().optional(),
    dailyRequestLimit: z.number().int().min(1).max(5000).optional(),
    memoryEnabled: z.boolean().optional(),
    maxHistoryMessages: z.number().int().min(0).max(50).optional(),
    contextRetentionMinutes: z.number().int().min(1).max(1440).optional(),
    allowDmContext: z.boolean().optional(),
    isolateRoomContext: z.boolean().optional(),
    permissions: z.record(z.boolean()).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid AI configuration fields.', details: parsed.error.flatten() });
    return;
  }

  const saved = await saveNewAiConfigVersion(parsed.data, req.authUser!.id);
  res.json({ config: saved });
});

adminRouter.get('/ai/versions', async (_req, res) => {
  const versions = await getAiConfigVersions();
  res.json({ versions });
});

adminRouter.post('/ai/versions/:versionId/restore', async (req, res) => {
  const restored = await restoreAiConfigVersion(req.params.versionId, req.authUser!.id);
  res.json({ config: restored });
});

adminRouter.post('/ai/playground', async (req, res) => {
  const schema = z.object({
    testMessage: z.string().trim().min(1).max(1500),
    presetKey: z.string().optional(),
    modelId: z.string().optional(),
    customSystemPrompt: z.string().optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(50).max(4096).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Enter a test message.' });
    return;
  }

  try {
    const result = await runPlaygroundTest({
      adminUserId: req.authUser!.id,
      ...parsed.data,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: 'AI_TEST_FAILED', message: err instanceof Error ? err.message : 'Playground test failed.' });
  }
});

adminRouter.get('/ai/usage', async (_req, res) => {
  const logs = await pool.query(
    `SELECT l.*, u.username FROM ai_usage_logs l LEFT JOIN users u ON u.id = l.user_id
     ORDER BY l.created_at DESC LIMIT 100`,
  );
  res.json({ logs: logs.rows });
});

adminRouter.get('/logs/audit', async (_req, res) => {
  const rows = await pool.query(
    `SELECT a.*, u.username AS actor_username FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.created_at DESC LIMIT 100`,
  );
  res.json({ logs: rows.rows });
});

adminRouter.get('/logs/system', async (_req, res) => {
  const rows = await pool.query('SELECT * FROM system_logs ORDER BY created_at DESC LIMIT 100');
  res.json({ logs: rows.rows });
});
