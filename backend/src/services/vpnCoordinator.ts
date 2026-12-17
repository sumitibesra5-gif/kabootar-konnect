import { config } from '../config';
import { pool } from '../db/pool';
import { KabootarUdpRelay, udpRelay } from './udpRelay';
import { broadcastToRoom } from './wsHub';

export async function allocateSubnetOctet(): Promise<number> {
  const used = await pool.query('SELECT subnet_octet FROM rooms ORDER BY subnet_octet ASC');
  const taken = new Set<number>(used.rows.map((r) => Number(r.subnet_octet)));
  for (let octet = 10; octet <= 254; octet++) {
    if (!taken.has(octet)) return octet;
  }
  throw new Error('Maximum number of active virtual LAN subnets reached.');
}

export async function allocateVirtualIp(roomId: string, subnetOctet: number): Promise<string> {
  const existing = await pool.query(
    'SELECT host(virtual_ip) AS ip FROM room_members WHERE room_id = $1',
    [roomId],
  );
  const taken = new Set<string>(existing.rows.map((r) => r.ip));
  for (let host = 2; host <= 254; host++) {
    const candidate = `10.88.${subnetOctet}.${host}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error('Room virtual IP pool exhausted.');
}

export async function getRoomVpnMesh(roomId: string, requestingUserId: string) {
  const roomRes = await pool.query(
    'SELECT id, name, subnet_octet FROM rooms WHERE id = $1 LIMIT 1',
    [roomId],
  );
  if (!roomRes.rowCount) return null;
  const room = roomRes.rows[0];

  const selfRes = await pool.query(
    `SELECT rm.user_id, u.username, host(rm.virtual_ip) AS virtual_ip, rm.wg_public_key, rm.public_endpoint, rm.relay_only, rm.vpn_connected, rm.latency_ms
     FROM room_members rm
     JOIN users u ON u.id = rm.user_id
     WHERE rm.room_id = $1 AND rm.user_id = $2`,
    [roomId, requestingUserId],
  );
  if (!selfRes.rowCount) return null;

  const peersRes = await pool.query(
    `SELECT rm.user_id, u.username, host(rm.virtual_ip) AS virtual_ip, rm.wg_public_key, rm.public_endpoint, rm.relay_only, rm.vpn_connected, rm.latency_ms, rm.last_heartbeat_at
     FROM room_members rm
     JOIN users u ON u.id = rm.user_id
     WHERE rm.room_id = $1 AND rm.user_id <> $2
     ORDER BY rm.joined_at ASC`,
    [roomId, requestingUserId],
  );

  const authTags = udpRelay.authorizePeer(roomId, requestingUserId);

  return {
    roomId: room.id,
    roomName: room.name,
    subnetCidr: `10.88.${room.subnet_octet}.0/24`,
    relayEndpoint: `${config.publicHost}:${config.udpRelayPort}`,
    roomTagHex: authTags.roomTagHex,
    self: {
      userId: selfRes.rows[0].user_id,
      username: selfRes.rows[0].username,
      virtualIp: selfRes.rows[0].virtual_ip,
      wgPublicKey: selfRes.rows[0].wg_public_key,
      publicEndpoint: selfRes.rows[0].public_endpoint,
      peerTagHex: authTags.peerTagHex,
      relayOnly: selfRes.rows[0].relay_only,
      vpnConnected: selfRes.rows[0].vpn_connected,
      latencyMs: selfRes.rows[0].latency_ms,
    },
    peers: peersRes.rows.map((p) => ({
      userId: p.user_id,
      username: p.username,
      virtualIp: p.virtual_ip,
      wgPublicKey: p.wg_public_key,
      publicEndpoint: p.public_endpoint,
      peerTagHex: KabootarUdpRelay.tagFromId(p.user_id).toString('hex'),
      relayOnly: p.relay_only,
      vpnConnected: p.vpn_connected,
      latencyMs: p.latency_ms,
      lastHeartbeatAt: p.last_heartbeat_at,
    })),
  };
}

export async function notifyRoomVpnChanged(roomId: string): Promise<void> {
  await broadcastToRoom(roomId, 'vpn_mesh_updated', { roomId });
}
