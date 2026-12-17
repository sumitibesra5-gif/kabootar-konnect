import { pool, logSystem } from '../db/pool';
import {
  AI_PRESETS,
  AiConfigRecord,
  buildSystemPrompt,
  getActiveAiConfigRaw,
} from './aiConfigService';

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenRouterResult {
  reply: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
}

export async function invokeMiliAssistant(params: {
  userId: string;
  username: string;
  prompt: string;
  channelType: 'global' | 'room' | 'dm';
  roomId?: string | null;
  recipientId?: string | null;
  roomPresetKey?: string | null;
}): Promise<OpenRouterResult> {
  const { configRecord, apiKey } = await getActiveAiConfigRaw();

  if (!configRecord.aiEnabled) {
    throw new Error('The @mili AI assistant is currently disabled by the administrator.');
  }
  if (!apiKey) {
    throw new Error('OpenRouter API key is not configured yet. An administrator can set it in the Admin Dashboard.');
  }

  // Enforce daily request limit per user
  const usageCountRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM ai_usage_logs
     WHERE user_id = $1 AND is_playground = FALSE AND created_at >= NOW() - INTERVAL '24 hours'`,
    [params.userId],
  );
  const usedToday = Number(usageCountRes.rows[0]?.cnt || 0);
  if (usedToday >= configRecord.dailyRequestLimit) {
    throw new Error(`Daily @mili request limit (${configRecord.dailyRequestLimit}) reached. Please try again later.`);
  }

  // Build isolated conversation memory
  const historyTurns: ChatTurn[] = [];
  const shouldLoadMemory =
    configRecord.memoryEnabled &&
    configRecord.permissions.use_memory !== false &&
    (params.channelType !== 'dm' || configRecord.allowDmContext);

  if (shouldLoadMemory) {
    const retentionCutoff = new Date(Date.now() - configRecord.contextRetentionMinutes * 60_000);
    if (params.channelType === 'room' && params.roomId) {
      const hist = await pool.query(
        `SELECT sender_username, is_ai, content FROM messages
         WHERE channel_type = 'room' AND room_id = $1 AND deleted_at IS NULL AND created_at >= $2
         ORDER BY created_at DESC LIMIT $3`,
        [params.roomId, retentionCutoff, configRecord.maxHistoryMessages],
      );
      for (const row of hist.rows.reverse()) {
        historyTurns.push({
          role: row.is_ai ? 'assistant' : 'user',
          content: row.is_ai ? row.content : `${row.sender_username}: ${row.content}`,
        });
      }
    } else if (params.channelType === 'global' && !configRecord.isolateRoomContext) {
      const hist = await pool.query(
        `SELECT sender_username, is_ai, content FROM messages
         WHERE channel_type = 'global' AND deleted_at IS NULL AND created_at >= $1
         ORDER BY created_at DESC LIMIT $2`,
        [retentionCutoff, configRecord.maxHistoryMessages],
      );
      for (const row of hist.rows.reverse()) {
        historyTurns.push({
          role: row.is_ai ? 'assistant' : 'user',
          content: row.is_ai ? row.content : `${row.sender_username}: ${row.content}`,
        });
      }
    }
  }

  const systemPrompt = buildSystemPrompt(configRecord, params.roomPresetKey);
  const messages: ChatTurn[] = [
    { role: 'system', content: systemPrompt },
    ...historyTurns,
    { role: 'user', content: `${params.username}: ${params.prompt}` },
  ];

  const startedAt = Date.now();
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://kabootarkonect.local',
        'X-Title': 'Kabootar Konect',
      },
      body: JSON.stringify({
        model: configRecord.modelId,
        messages,
        temperature: configRecord.temperature,
        max_tokens: configRecord.maxTokens,
        top_p: configRecord.topP,
      }),
    });

    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      const errBody = await response.text();
      await pool.query(
        `INSERT INTO ai_usage_logs (user_id, room_id, model_id, latency_ms, status, is_playground)
         VALUES ($1, $2, $3, $4, 'error', FALSE)`,
        [params.userId, params.roomId || null, configRecord.modelId, latencyMs],
      );
      await logSystem('error', 'openrouter', `OpenRouter HTTP ${response.status}`, { detail: errBody.slice(0, 300) });
      throw new Error(`OpenRouter request failed (${response.status}). Check model ID and API key in Admin Dashboard.`);
    }

    const data = (await response.json()) as any;
    const reply = data?.choices?.[0]?.message?.content?.trim();
    if (!reply) {
      throw new Error('OpenRouter returned an empty response.');
    }
    const promptTokens = Number(data?.usage?.prompt_tokens || 0);
    const completionTokens = Number(data?.usage?.completion_tokens || 0);

    await pool.query(
      `INSERT INTO ai_usage_logs (user_id, room_id, model_id, prompt_tokens, completion_tokens, latency_ms, status, is_playground)
       VALUES ($1, $2, $3, $4, $5, $6, 'success', FALSE)`,
      [params.userId, params.roomId || null, configRecord.modelId, promptTokens, completionTokens, latencyMs],
    );

    return { reply, modelId: configRecord.modelId, promptTokens, completionTokens, latencyMs };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('OpenRouter')) {
      throw err;
    }
    await logSystem('error', 'openrouter', 'OpenRouter call exception', { error: String(err) });
    throw err;
  }
}

export async function runPlaygroundTest(params: {
  adminUserId: string;
  testMessage: string;
  presetKey?: string;
  modelId?: string;
  customSystemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<OpenRouterResult & { systemPromptPreview: string }> {
  const { configRecord, apiKey } = await getActiveAiConfigRaw();
  const effectiveConfig: AiConfigRecord = {
    ...configRecord,
    presetKey: params.presetKey || configRecord.presetKey,
    modelId: params.modelId || configRecord.modelId,
    customSystemPrompt: params.customSystemPrompt ?? configRecord.customSystemPrompt,
    temperature: params.temperature ?? configRecord.temperature,
    maxTokens: params.maxTokens ?? configRecord.maxTokens,
  };

  const preset = AI_PRESETS.find((p) => p.key === effectiveConfig.presetKey);
  if (preset) {
    effectiveConfig.personality = preset.personality;
    effectiveConfig.tone = preset.tone;
    effectiveConfig.communicationStyle = preset.communicationStyle;
  }

  const systemPromptPreview = buildSystemPrompt(effectiveConfig, params.presetKey || null);
  if (!apiKey) {
    throw new Error('OpenRouter API key is not configured yet. Enter your OpenRouter API key in Model Management first.');
  }

  const startedAt = Date.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://kabootarkonect.local',
      'X-Title': 'Kabootar Konect Admin Playground',
    },
    body: JSON.stringify({
      model: effectiveConfig.modelId,
      messages: [
        { role: 'system', content: systemPromptPreview },
        { role: 'user', content: params.testMessage },
      ],
      temperature: effectiveConfig.temperature,
      max_tokens: effectiveConfig.maxTokens,
      top_p: effectiveConfig.topP,
    }),
  });

  const latencyMs = Date.now() - startedAt;
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenRouter error ${response.status}: ${errText.slice(0, 240)}`);
  }

  const data = (await response.json()) as any;
  const reply = data?.choices?.[0]?.message?.content?.trim() || '';
  const promptTokens = Number(data?.usage?.prompt_tokens || 0);
  const completionTokens = Number(data?.usage?.completion_tokens || 0);

  await pool.query(
    `INSERT INTO ai_usage_logs (user_id, model_id, prompt_tokens, completion_tokens, latency_ms, status, is_playground)
     VALUES ($1, $2, $3, $4, $5, 'success', TRUE)`,
    [params.adminUserId, effectiveConfig.modelId, promptTokens, completionTokens, latencyMs],
  );

  return {
    reply,
    modelId: effectiveConfig.modelId,
    promptTokens,
    completionTokens,
    latencyMs,
    systemPromptPreview,
  };
}
