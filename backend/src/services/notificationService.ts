import { pool } from '../db/pool';

export type WsBroadcaster = (userId: string, event: string, payload: unknown) => void;

let broadcaster: WsBroadcaster | null = null;

export function registerNotificationBroadcaster(fn: WsBroadcaster): void {
  broadcaster = fn;
}

export async function createNotification(
  userId: string,
  type: string,
  title: string,
  body: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const result = await pool.query(
    `INSERT INTO notifications (user_id, type, title, body, payload_json)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, user_id, type, title, body, payload_json, is_read, created_at`,
    [userId, type, title, body, JSON.stringify(payload)],
  );
  if (broadcaster && result.rows[0]) {
    broadcaster(userId, 'notification', result.rows[0]);
  }
}
