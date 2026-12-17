import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { getRoomVpnMesh, notifyRoomVpnChanged } from '../../services/vpnCoordinator';

export const vpnRouter = Router();

vpnRouter.get('/rooms/:roomId/mesh', requireAuth, async (req, res) => {
  const mesh = await getRoomVpnMesh(req.params.roomId, req.authUser!.id);
  if (!mesh) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Join the room first to receive Kabootar Virtual LAN mesh configuration.' });
    return;
  }
  res.json(mesh);
});

vpnRouter.post('/rooms/:roomId/endpoint', requireAuth, async (req, res) => {
  const schema = z.object({
    wgPublicKey: z.string().trim().min(32).max(64),
    publicEndpoint: z.string().trim().max(120).optional().nullable(),
    relayOnly: z.boolean().optional().default(false),
    vpnConnected: z.boolean().optional().default(true),
    latencyMs: z.number().int().min(0).max(9999).optional().nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid WireGuard public key is required.' });
    return;
  }

  const d = parsed.data;
  const updated = await pool.query(
    `UPDATE room_members SET
      wg_public_key = $1,
      public_endpoint = COALESCE($2, public_endpoint),
      relay_only = $3,
      vpn_connected = $4,
      latency_ms = COALESCE($5, latency_ms),
      last_heartbeat_at = NOW()
     WHERE room_id = $6 AND user_id = $7
     RETURNING host(virtual_ip) AS virtual_ip`,
    [d.wgPublicKey, d.publicEndpoint ?? null, d.relayOnly, d.vpnConnected, d.latencyMs ?? null, req.params.roomId, req.authUser!.id],
  );
  if (!updated.rowCount) {
    res.status(404).json({ error: 'NOT_A_MEMBER', message: 'You are not a member of this room.' });
    return;
  }

  await notifyRoomVpnChanged(req.params.roomId);
  const mesh = await getRoomVpnMesh(req.params.roomId, req.authUser!.id);
  res.json(mesh);
});

vpnRouter.post('/rooms/:roomId/disconnect', requireAuth, async (req, res) => {
  await pool.query(
    'UPDATE room_members SET vpn_connected = FALSE, last_heartbeat_at = NOW() WHERE room_id = $1 AND user_id = $2',
    [req.params.roomId, req.authUser!.id],
  );
  await notifyRoomVpnChanged(req.params.roomId);
  res.json({ ok: true });
});
