import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuth } from '../../middleware/auth';
import { getActiveAiConfig } from '../../services/aiConfigService';
import { createNotification } from '../../services/notificationService';
import { invokeMiliAssistant } from '../../services/openRouterService';
import { broadcastGlobal, broadcastToRoom, broadcastToUser } from '../../services/wsHub';

export const chatRouter = Router();

function containsMiliMention(text: string): boolean {
  return /(^|\s)@mili\b/i.test(text) || /@\s*m\s*i\s*l\s*i\b/i.test(text);
}

function stripMiliMention(text: string): string {
  return text.replace(/@\s*m\s*i\s*l\s*i\b/gi, '').trim() || 'Hello Mili!';
}

chatRouter.get('/messages', requireAuth, async (req, res) => {
  const channelType = String(req.query.channelType || 'global');
  const roomId = req.query.roomId ? String(req.query.roomId) : null;
  const peerUserId = req.query.peerUserId ? String(req.query.peerUserId) : null;

  if (channelType === 'room') {
    if (!roomId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomId is required for room chat.' });
      return;
    }
    const member = await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, req.authUser!.id]);
    if (!member.rowCount && req.authUser!.role !== 'admin') {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Join the room to read room messages.' });
      return;
    }
    const rows = await pool.query(
      `SELECT m.* FROM messages m
       WHERE m.channel_type = 'room' AND m.room_id = $1 AND m.deleted_at IS NULL
         AND (m.sender_id IS NULL OR NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $2 AND b.blocked_id = m.sender_id))
       ORDER BY m.created_at DESC LIMIT 80`,
      [roomId, req.authUser!.id],
    );
    res.json({ messages: rows.rows.reverse() });
    return;
  }

  if (channelType === 'dm') {
    if (!peerUserId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'peerUserId is required for private messages.' });
      return;
    }
    const rows = await pool.query(
      `SELECT m.* FROM messages m
       WHERE m.channel_type = 'dm' AND m.deleted_at IS NULL
         AND ((m.sender_id = $1 AND m.recipient_id = $2) OR (m.sender_id = $2 AND m.recipient_id = $1))
       ORDER BY m.created_at DESC LIMIT 80`,
      [req.authUser!.id, peerUserId],
    );
    res.json({ messages: rows.rows.reverse() });
    return;
  }

  const rows = await pool.query(
    `SELECT m.* FROM messages m
     WHERE m.channel_type = 'global' AND m.deleted_at IS NULL
       AND (m.sender_id IS NULL OR NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $1 AND b.blocked_id = m.sender_id))
     ORDER BY m.created_at DESC LIMIT 80`,
    [req.authUser!.id],
  );
  res.json({ messages: rows.rows.reverse() });
});

chatRouter.post('/messages', requireAuth, async (req, res) => {
  const schema = z.object({
    channelType: z.enum(['global', 'room', 'dm']),
    roomId: z.string().uuid().optional().nullable(),
    recipientId: z.string().uuid().optional().nullable(),
    replyToId: z.string().uuid().optional().nullable(),
    content: z.string().trim().min(1).max(2000),
    forceAi: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Message content is required (max 2000 chars).' });
    return;
  }

  const { channelType, roomId, recipientId, replyToId, content, forceAi } = parsed.data;
  let roomPresetKey: string | null = null;

  if (channelType === 'room') {
    if (!roomId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomId is required.' });
      return;
    }
    const member = await pool.query(
      'SELECT r.ai_preset_key FROM room_members rm JOIN rooms r ON r.id = rm.room_id WHERE rm.room_id = $1 AND rm.user_id = $2',
      [roomId, req.authUser!.id],
    );
    if (!member.rowCount) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'You must be a member of this room to post.' });
      return;
    }
    roomPresetKey = member.rows[0].ai_preset_key;
  }

  if (channelType === 'dm') {
    if (!recipientId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'recipientId is required for private messages.' });
      return;
    }
    const blocked = await pool.query(
      'SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
      [req.authUser!.id, recipientId],
    );
    if (blocked.rowCount) {
      res.status(403).json({ error: 'BLOCKED', message: 'Private message blocked.' });
      return;
    }
  }

  const inserted = await pool.query(
    `INSERT INTO messages (channel_type, room_id, recipient_id, sender_id, sender_username, is_ai, reply_to_id, content)
     VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7)
     RETURNING *`,
    [channelType, roomId || null, recipientId || null, req.authUser!.id, req.authUser!.username, replyToId || null, content],
  );
  const savedMessage = inserted.rows[0];

  if (channelType === 'global') {
    broadcastGlobal('chat_message', savedMessage);
  } else if (channelType === 'room' && roomId) {
    await broadcastToRoom(roomId, 'chat_message', savedMessage);
  } else if (channelType === 'dm' && recipientId) {
    broadcastToUser(req.authUser!.id, 'chat_message', savedMessage);
    broadcastToUser(recipientId, 'chat_message', savedMessage);
    await createNotification(recipientId, 'dm_message', `Message from ${req.authUser!.username}`, content.slice(0, 120), {
      senderId: req.authUser!.id,
      senderUsername: req.authUser!.username,
    });
  }

  // Detect @username mentions for notifications
  const mentionMatches = content.match(/@([a-zA-Z0-9_.-]{3,32})/g) || [];
  for (const tag of mentionMatches) {
    const uname = tag.slice(1).toLowerCase();
    if (uname !== 'mili' && uname !== req.authUser!.username.toLowerCase()) {
      const targetUser = await pool.query('SELECT id FROM users WHERE LOWER(username) = $1 LIMIT 1', [uname]);
      if (targetUser.rowCount) {
        await createNotification(targetUser.rows[0].id, 'mention', `${req.authUser!.username} mentioned you`, content.slice(0, 120), {
          channelType,
          roomId,
        });
      }
    }
  }

  // Trigger @mili AI response asynchronously if mentioned or permitted general participation
  let aiMessage: any = null;
  let aiError: string | null = null;
  const aiCfg = await getActiveAiConfig();
  const isMentioned = forceAi || containsMiliMention(content);
  const shouldTriggerGeneral =
    channelType === 'room' &&
    aiCfg.participateGeneral &&
    !aiCfg.respondOnlyWhenMentioned &&
    aiCfg.permissions.participate_room_chat === true;

  if (isMentioned || shouldTriggerGeneral) {
    try {
      const result = await invokeMiliAssistant({
        userId: req.authUser!.id,
        username: req.authUser!.username,
        prompt: stripMiliMention(content),
        channelType,
        roomId,
        recipientId,
        roomPresetKey,
      });

      const aiInsert = await pool.query(
        `INSERT INTO messages (channel_type, room_id, recipient_id, sender_id, sender_username, is_ai, reply_to_id, content)
         VALUES ($1, $2, $3, NULL, $4, TRUE, $5, $6)
         RETURNING *`,
        [channelType, roomId || null, channelType === 'dm' ? req.authUser!.id : null, `@${aiCfg.aiName.toLowerCase()}`, savedMessage.id, result.reply],
      );
      aiMessage = aiInsert.rows[0];

      if (channelType === 'global') {
        broadcastGlobal('chat_message', aiMessage);
      } else if (channelType === 'room' && roomId) {
        await broadcastToRoom(roomId, 'chat_message', aiMessage);
      } else if (channelType === 'dm') {
        broadcastToUser(req.authUser!.id, 'chat_message', aiMessage);
      }

      await createNotification(req.authUser!.id, 'ai_reply', `@${aiCfg.aiName.toLowerCase()} replied`, result.reply.slice(0, 120), {
        channelType,
        roomId,
      });
    } catch (err) {
      aiError = err instanceof Error ? err.message : 'AI assistant error';
    }
  }

  res.status(201).json({ message: savedMessage, aiMessage, aiError });
});

chatRouter.patch('/messages/:messageId', requireAuth, async (req, res) => {
  const schema = z.object({ content: z.string().trim().min(1).max(2000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Valid content required.' });
    return;
  }
  const updated = await pool.query(
    `UPDATE messages SET content = $1, edited_at = NOW()
     WHERE id = $2 AND sender_id = $3 AND deleted_at IS NULL
     RETURNING *`,
    [parsed.data.content, req.params.messageId, req.authUser!.id],
  );
  if (!updated.rowCount) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Message not found or permission denied.' });
    return;
  }
  const msg = updated.rows[0];
  if (msg.channel_type === 'global') broadcastGlobal('chat_message_edited', msg);
  if (msg.channel_type === 'room' && msg.room_id) await broadcastToRoom(msg.room_id, 'chat_message_edited', msg);
  res.json({ message: msg });
});

chatRouter.delete('/messages/:messageId', requireAuth, async (req, res) => {
  const msgRes = await pool.query('SELECT * FROM messages WHERE id = $1 LIMIT 1', [req.params.messageId]);
  if (!msgRes.rowCount) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Message not found.' });
    return;
  }
  const msg = msgRes.rows[0];
  if (msg.sender_id !== req.authUser!.id && req.authUser!.role !== 'admin') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot delete another user message.' });
    return;
  }
  await pool.query('UPDATE messages SET deleted_at = NOW() WHERE id = $1', [msg.id]);
  if (msg.channel_type === 'global') broadcastGlobal('chat_message_deleted', { id: msg.id });
  if (msg.channel_type === 'room' && msg.room_id) await broadcastToRoom(msg.room_id, 'chat_message_deleted', { id: msg.id });
  res.json({ ok: true });
});

chatRouter.post('/messages/:messageId/report', requireAuth, async (req, res) => {
  const schema = z.object({ reason: z.string().trim().min(3).max(400) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please provide a report reason.' });
    return;
  }
  await pool.query(
    'INSERT INTO message_reports (message_id, reporter_id, reason) VALUES ($1, $2, $3)',
    [req.params.messageId, req.authUser!.id, parsed.data.reason],
  );
  res.status(201).json({ ok: true });
});
