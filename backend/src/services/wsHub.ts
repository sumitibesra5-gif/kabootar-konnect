import { IncomingMessage } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { pool } from '../db/pool';
import { verifyBearerToken } from '../middleware/auth';
import { registerNotificationBroadcaster } from './notificationService';

interface ConnectedSocket {
  ws: WebSocket;
  userId: string;
  username: string;
  jti: string;
  subscribedRooms: Set<string>;
}

const userSockets = new Map<string, Set<ConnectedSocket>>();

export function broadcastToUser(userId: string, event: string, data: unknown): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;
  const payload = JSON.stringify({ event, data, timestamp: new Date().toISOString() });
  for (const conn of sockets) {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(payload);
    }
  }
}

export async function broadcastToRoom(roomId: string, event: string, data: unknown): Promise<void> {
  const members = await pool.query('SELECT user_id FROM room_members WHERE room_id = $1', [roomId]);
  const payload = JSON.stringify({ event, roomId, data, timestamp: new Date().toISOString() });
  for (const row of members.rows) {
    const sockets = userSockets.get(row.user_id);
    if (!sockets) continue;
    for (const conn of sockets) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(payload);
      }
    }
  }
}

export function broadcastGlobal(event: string, data: unknown): void {
  const payload = JSON.stringify({ event, data, timestamp: new Date().toISOString() });
  for (const sockets of userSockets.values()) {
    for (const conn of sockets) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(payload);
      }
    }
  }
}

export function revokeAndDisconnectUser(userId: string, reason: string): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;
  const payload = JSON.stringify({
    event: 'account_banned',
    data: { reason },
    timestamp: new Date().toISOString(),
  });
  for (const conn of sockets) {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(payload);
      conn.ws.close(4003, reason);
    }
  }
  userSockets.delete(userId);
}

export function getOnlineUserIds(): string[] {
  return Array.from(userSockets.keys());
}

export function attachWebSocketHub(wss: WebSocketServer): void {
  registerNotificationBroadcaster(broadcastToUser);

  wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const token = url.searchParams.get('token') || '';
      const authUser = token ? await verifyBearerToken(token) : null;
      if (!authUser) {
        ws.close(4001, 'Unauthorized');
        return;
      }

      const conn: ConnectedSocket = {
        ws,
        userId: authUser.id,
        username: authUser.username,
        jti: authUser.jti,
        subscribedRooms: new Set(),
      };

      const existing = userSockets.get(authUser.id) || new Set<ConnectedSocket>();
      const wasOffline = existing.size === 0;
      existing.add(conn);
      userSockets.set(authUser.id, existing);

      if (wasOffline) {
        await pool.query('UPDATE users SET is_online = TRUE, last_seen_at = NOW() WHERE id = $1', [authUser.id]);
        broadcastGlobal('presence_update', { userId: authUser.id, username: authUser.username, isOnline: true });
      }

      ws.send(JSON.stringify({ event: 'connected', data: { userId: authUser.id, username: authUser.username } }));

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as { type?: string; roomId?: string; latencyMs?: number };
          if (msg.type === 'ping') {
            ws.send(JSON.stringify({ event: 'pong', data: { serverTime: Date.now() } }));
          } else if (msg.type === 'subscribe_room' && msg.roomId) {
            const member = await pool.query(
              'SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2',
              [msg.roomId, authUser.id],
            );
            if (member.rowCount) {
              conn.subscribedRooms.add(msg.roomId);
            }
          } else if (msg.type === 'vpn_heartbeat' && msg.roomId && typeof msg.latencyMs === 'number') {
            await pool.query(
              'UPDATE room_members SET latency_ms = $1, vpn_connected = TRUE, last_heartbeat_at = NOW() WHERE room_id = $2 AND user_id = $3',
              [Math.max(0, Math.min(9999, Math.round(msg.latencyMs))), msg.roomId, authUser.id],
            );
          }
        } catch {
          // Ignore malformed client frames
        }
      });

      ws.on('close', async () => {
        const set = userSockets.get(authUser.id);
        if (set) {
          set.delete(conn);
          if (set.size === 0) {
            userSockets.delete(authUser.id);
            await pool.query('UPDATE users SET is_online = FALSE, last_seen_at = NOW() WHERE id = $1', [authUser.id]);
            broadcastGlobal('presence_update', { userId: authUser.id, username: authUser.username, isOnline: false });
          }
        }
      });
    } catch {
      ws.close(4000, 'Connection error');
    }
  });
}
