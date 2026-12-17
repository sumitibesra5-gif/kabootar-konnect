import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { AI_PRESETS } from '../../services/aiConfigService';
import { createNotification } from '../../services/notificationService';
import { udpRelay } from '../../services/udpRelay';
import {
  allocateSubnetOctet,
  allocateVirtualIp,
  notifyRoomVpnChanged,
} from '../../services/vpnCoordinator';
import { broadcastToRoom } from '../../services/wsHub';

export const roomsRouter = Router();

const createRoomSchema = z.object({
  name: z.string().trim().min(2).max(64),
  description: z.string().trim().max(300).optional().default(''),
  category: z.string().trim().min(2).max(32).optional().default('Survival'),
  gameType: z.string().trim().min(2).max(32).optional().default('Minecraft'),
  maxPlayers: z.number().int().min(2).max(64).optional().default(8),
  isPublic: z.boolean().optional().default(true),
  password: z.string().max(64).optional(),
  aiPresetKey: z.string().max(40).optional().default('friendly_assistant'),
});

function generateRoomCode(): string {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

roomsRouter.get('/', requireAuth, async (req, res) => {
  const search = String(req.query.search || '').trim();
  const game = String(req.query.game || '').trim();
  const category = String(req.query.category || '').trim();
  const scope = String(req.query.scope || 'public'); // 'public' | 'mine'

  const params: unknown[] = [req.authUser!.id];
  const filters: string[] = [];

  if (scope === 'mine') {
    filters.push('EXISTS (SELECT 1 FROM room_members rm2 WHERE rm2.room_id = r.id AND rm2.user_id = $1)');
  } else {
    filters.push('r.is_public = TRUE');
  }

  if (search) {
    params.push(`%${search}%`);
    filters.push(`(r.name ILIKE $${params.length} OR r.description ILIKE $${params.length} OR r.code ILIKE $${params.length})`);
  }
  if (game && game.toLowerCase() !== 'all') {
    params.push(game);
    filters.push(`LOWER(r.game_type) = LOWER($${params.length})`);
  }
  if (category && category.toLowerCase() !== 'all') {
    params.push(category);
    filters.push(`LOWER(r.category) = LOWER($${params.length})`);
  }

  const query = `
    SELECT r.id, r.code, r.name, r.description, r.category, r.game_type, r.owner_id,
           u.username AS owner_username, r.max_players, r.is_public,
           (r.password_hash IS NOT NULL) AS has_password,
           r.subnet_octet, r.ai_preset_key, r.created_at,
           COUNT(rm.user_id)::int AS member_count,
           COUNT(rm.user_id) FILTER (WHERE rm.vpn_connected = TRUE)::int AS online_vpn_count,
           BOOL_OR(rm.user_id = $1) AS is_member
    FROM rooms r
    JOIN users u ON u.id = r.owner_id
    LEFT JOIN room_members rm ON rm.room_id = r.id
    WHERE ${filters.join(' AND ')}
    GROUP BY r.id, u.username
    ORDER BY member_count DESC, r.created_at DESC
    LIMIT 60
  `;

  const result = await pool.query(query, params);
  res.json({
    rooms: result.rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      category: r.category,
      gameType: r.game_type,
      ownerId: r.owner_id,
      ownerUsername: r.owner_username,
      maxPlayers: Number(r.max_players),
      isPublic: Boolean(r.is_public),
      hasPassword: Boolean(r.has_password),
      subnetCidr: `10.88.${r.subnet_octet}.0/24`,
      aiPresetKey: r.ai_preset_key,
      memberCount: Number(r.member_count),
      onlineVpnCount: Number(r.online_vpn_count),
      isMember: Boolean(r.is_member),
      createdAt: r.created_at,
    })),
  });
});

roomsRouter.post('/', requireAuth, async (req, res) => {
  const parsed = createRoomSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid room configuration.', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  const presetExists = AI_PRESETS.some((p) => p.key === d.aiPresetKey);
  const aiPresetKey = presetExists ? d.aiPresetKey : 'friendly_assistant';

  const subnetOctet = await allocateSubnetOctet();
  const passwordHash = d.password && d.password.trim() ? await bcrypt.hash(d.password.trim(), 10) : null;
  const code = generateRoomCode();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const roomRes = await client.query(
      `INSERT INTO rooms (code, name, description, category, game_type, owner_id, max_players, is_public, password_hash, subnet_octet, ai_preset_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [code, d.name, d.description, d.category, d.gameType, req.authUser!.id, d.maxPlayers, d.isPublic, passwordHash, subnetOctet, aiPresetKey],
    );
    const room = roomRes.rows[0];
    const virtualIp = `10.88.${subnetOctet}.2`;
    await client.query(
      `INSERT INTO room_members (room_id, user_id, role, virtual_ip)
       VALUES ($1, $2, 'owner', $3::inet)`,
      [room.id, req.authUser!.id, virtualIp],
    );
    await client.query('COMMIT');
    udpRelay.authorizePeer(room.id, req.authUser!.id);

    res.status(201).json({
      id: room.id,
      code: room.code,
      name: room.name,
      description: room.description,
      category: room.category,
      gameType: room.game_type,
      ownerId: room.owner_id,
      maxPlayers: room.max_players,
      isPublic: room.is_public,
      hasPassword: Boolean(room.password_hash),
      subnetCidr: `10.88.${room.subnet_octet}.0/24`,
      virtualIp,
      aiPresetKey: room.ai_preset_key,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

roomsRouter.post('/join', requireAuth, async (req, res) => {
  const schema = z.object({
    roomIdOrCode: z.string().trim().min(1),
    password: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Room ID or invite code is required.' });
    return;
  }

  const target = parsed.data.roomIdOrCode;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target);
  const roomRes = await pool.query(
    isUuid ? 'SELECT * FROM rooms WHERE id = $1 LIMIT 1' : 'SELECT * FROM rooms WHERE UPPER(code) = UPPER($1) LIMIT 1',
    [target],
  );
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'No room matched that ID or code.' });
    return;
  }

  const room = roomRes.rows[0];
  const existing = await pool.query(
    'SELECT host(virtual_ip) AS virtual_ip FROM room_members WHERE room_id = $1 AND user_id = $2',
    [room.id, req.authUser!.id],
  );
  if (existing.rowCount) {
    udpRelay.authorizePeer(room.id, req.authUser!.id);
    res.json({ roomId: room.id, virtualIp: existing.rows[0].virtual_ip, subnetCidr: `10.88.${room.subnet_octet}.0/24` });
    return;
  }

  if (room.password_hash) {
    if (!parsed.data.password) {
      res.status(403).json({ error: 'PASSWORD_REQUIRED', message: 'This room requires a password.' });
      return;
    }
    const ok = await bcrypt.compare(parsed.data.password, room.password_hash);
    if (!ok) {
      res.status(403).json({ error: 'INVALID_PASSWORD', message: 'Incorrect room password.' });
      return;
    }
  }

  const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM room_members WHERE room_id = $1', [room.id]);
  if (Number(countRes.rows[0].cnt) >= Number(room.max_players)) {
    res.status(409).json({ error: 'ROOM_FULL', message: 'This room has reached its maximum player limit.' });
    return;
  }

  const virtualIp = await allocateVirtualIp(room.id, Number(room.subnet_octet));
  await pool.query(
    'INSERT INTO room_members (room_id, user_id, role, virtual_ip) VALUES ($1, $2, $3, $4::inet)',
    [room.id, req.authUser!.id, 'member', virtualIp],
  );

  udpRelay.authorizePeer(room.id, req.authUser!.id);
  await notifyRoomVpnChanged(room.id);
  await broadcastToRoom(room.id, 'room_member_joined', { userId: req.authUser!.id, username: req.authUser!.username, virtualIp });

  res.json({ roomId: room.id, virtualIp, subnetCidr: `10.88.${room.subnet_octet}.0/24` });
});

roomsRouter.get('/:roomId', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const memberCheck = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, req.authUser!.id]);
  const roomRes = await pool.query(
    `SELECT r.*, u.username AS owner_username FROM rooms r JOIN users u ON u.id = r.owner_id WHERE r.id = $1 LIMIT 1`,
    [roomId],
  );
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room does not exist.' });
    return;
  }
  const room = roomRes.rows[0];
  if (!room.is_public && !memberCheck.rowCount && req.authUser!.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Private room details require membership.' });
    return;
  }

  const membersRes = await pool.query(
    `SELECT rm.user_id, u.username, u.avatar_url, u.is_online, rm.role,
            host(rm.virtual_ip) AS virtual_ip, rm.vpn_connected, rm.latency_ms, rm.joined_at
     FROM room_members rm
     JOIN users u ON u.id = rm.user_id
     WHERE rm.room_id = $1
     ORDER BY rm.role DESC, rm.joined_at ASC`,
    [roomId],
  );

  const mcRes = await pool.query(
    'SELECT * FROM minecraft_sessions WHERE room_id = $1 AND is_active = TRUE ORDER BY updated_at DESC',
    [roomId],
  );

  res.json({
    room: {
      id: room.id,
      code: room.code,
      name: room.name,
      description: room.description,
      category: room.category,
      gameType: room.game_type,
      ownerId: room.owner_id,
      ownerUsername: room.owner_username,
      maxPlayers: Number(room.max_players),
      isPublic: Boolean(room.is_public),
      hasPassword: Boolean(room.password_hash),
      subnetCidr: `10.88.${room.subnet_octet}.0/24`,
      aiPresetKey: room.ai_preset_key,
      isMember: Boolean(memberCheck.rowCount),
      createdAt: room.created_at,
    },
    members: membersRes.rows.map((m) => ({
      userId: m.user_id,
      username: m.username,
      avatarUrl: m.avatar_url || null,
      isOnline: Boolean(m.is_online),
      role: m.role,
      virtualIp: memberCheck.rowCount ? m.virtual_ip : null,
      vpnConnected: Boolean(m.vpn_connected),
      latencyMs: m.latency_ms !== null ? Number(m.latency_ms) : null,
      joinedAt: m.joined_at,
    })),
    minecraftSessions: mcRes.rows,
  });
});

roomsRouter.post('/:roomId/leave', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  await pool.query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, req.authUser!.id]);
  await pool.query('UPDATE minecraft_sessions SET is_active = FALSE WHERE room_id = $1 AND host_user_id = $2', [roomId, req.authUser!.id]);
  udpRelay.revokePeer(roomId, req.authUser!.id);
  await notifyRoomVpnChanged(roomId);
  await broadcastToRoom(roomId, 'room_member_left', { userId: req.authUser!.id, username: req.authUser!.username });
  res.json({ ok: true });
});

roomsRouter.patch('/:roomId', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const roomRes = await pool.query('SELECT * FROM rooms WHERE id = $1 LIMIT 1', [roomId]);
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room not found.' });
    return;
  }
  const room = roomRes.rows[0];
  if (room.owner_id !== req.authUser!.id && req.authUser!.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Only the room owner can modify room settings.' });
    return;
  }

  const schema = z.object({
    name: z.string().trim().min(2).max(64).optional(),
    description: z.string().trim().max(300).optional(),
    maxPlayers: z.number().int().min(2).max(64).optional(),
    isPublic: z.boolean().optional(),
    aiPresetKey: z.string().max(40).optional(),
    transferOwnerUserId: z.string().uuid().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid room update.' });
    return;
  }

  const d = parsed.data;
  if (d.aiPresetKey && !AI_PRESETS.some((p) => p.key === d.aiPresetKey)) {
    res.status(400).json({ error: 'INVALID_PRESET', message: 'Selected AI personality preset is not administrator-approved.' });
    return;
  }

  if (d.transferOwnerUserId) {
    const memberCheck = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, d.transferOwnerUserId]);
    if (!memberCheck.rowCount) {
      res.status(400).json({ error: 'NOT_A_MEMBER', message: 'Target user must be a member of the room before transferring ownership.' });
      return;
    }
    await pool.query("UPDATE room_members SET role = 'member' WHERE room_id = $1 AND user_id = $2", [roomId, room.owner_id]);
    await pool.query("UPDATE room_members SET role = 'owner' WHERE room_id = $1 AND user_id = $2", [roomId, d.transferOwnerUserId]);
  }

  const updated = await pool.query(
    `UPDATE rooms SET
      name = COALESCE($1, name),
      description = COALESCE($2, description),
      max_players = COALESCE($3, max_players),
      is_public = COALESCE($4, is_public),
      ai_preset_key = COALESCE($5, ai_preset_key),
      owner_id = COALESCE($6, owner_id)
     WHERE id = $7
     RETURNING *`,
    [d.name ?? null, d.description ?? null, d.maxPlayers ?? null, d.isPublic ?? null, d.aiPresetKey ?? null, d.transferOwnerUserId ?? null, roomId],
  );

  await broadcastToRoom(roomId, 'room_updated', updated.rows[0]);
  res.json({ room: updated.rows[0] });
});

roomsRouter.post('/:roomId/kick/:targetUserId', requireAuth, async (req, res) => {
  const { roomId, targetUserId } = req.params;
  const roomRes = await pool.query('SELECT owner_id, name FROM rooms WHERE id = $1 LIMIT 1', [roomId]);
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room not found.' });
    return;
  }
  if (roomRes.rows[0].owner_id !== req.authUser!.id && req.authUser!.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Only the room owner can kick members.' });
    return;
  }
  if (targetUserId === roomRes.rows[0].owner_id) {
    res.status(400).json({ error: 'CANNOT_KICK_OWNER', message: 'Cannot kick the room owner.' });
    return;
  }

  await pool.query('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, targetUserId]);
  await pool.query('UPDATE minecraft_sessions SET is_active = FALSE WHERE room_id = $1 AND host_user_id = $2', [roomId, targetUserId]);
  udpRelay.revokePeer(roomId, targetUserId);
  await notifyRoomVpnChanged(roomId);
  await createNotification(targetUserId, 'room_kicked', 'Removed from Room', `You were removed from ${roomRes.rows[0].name}.`, { roomId });
  res.json({ ok: true });
});

roomsRouter.post('/:roomId/invite', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const schema = z.object({ recipientId: z.string().uuid() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid recipientId is required.' });
    return;
  }
  const roomRes = await pool.query('SELECT id, name, code FROM rooms WHERE id = $1 LIMIT 1', [roomId]);
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room not found.' });
    return;
  }
  const member = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, req.authUser!.id]);
  if (!member.rowCount) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Only room members can invite friends.' });
    return;
  }

  await pool.query(
    'INSERT INTO room_invites (room_id, sender_id, recipient_id) VALUES ($1, $2, $3)',
    [roomId, req.authUser!.id, parsed.data.recipientId],
  );
  await createNotification(
    parsed.data.recipientId,
    'room_invite',
    'Room Invitation',
    `${req.authUser!.username} invited you to join ${roomRes.rows[0].name} (Code: ${roomRes.rows[0].code}).`,
    { roomId, roomCode: roomRes.rows[0].code, roomName: roomRes.rows[0].name },
  );
  res.json({ ok: true });
});

roomsRouter.delete('/:roomId', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const roomRes = await pool.query('SELECT owner_id FROM rooms WHERE id = $1 LIMIT 1', [roomId]);
  if (!roomRes.rowCount) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room not found.' });
    return;
  }
  if (roomRes.rows[0].owner_id !== req.authUser!.id && req.authUser!.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Only the room owner can delete this room.' });
    return;
  }
  const members = await pool.query('SELECT user_id FROM room_members WHERE room_id = $1', [roomId]);
  for (const m of members.rows) {
    udpRelay.revokePeer(roomId, m.user_id);
  }
  await broadcastToRoom(roomId, 'room_deleted', { roomId });
  await pool.query('DELETE FROM rooms WHERE id = $1', [roomId]);
  res.json({ ok: true });
});
