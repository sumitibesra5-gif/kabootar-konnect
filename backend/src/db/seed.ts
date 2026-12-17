import bcrypt from 'bcryptjs';
import { config } from '../config';
import { encryptSecret } from '../utils/crypto';
import { pool } from './pool';

export async function seedInitialData(): Promise<void> {
  const existingAdmin = await pool.query("SELECT id FROM users WHERE username = 'mili' LIMIT 1");
  if (!existingAdmin.rowCount) {
    const initialPassword = process.env.ADMIN_INITIAL_PASSWORD || 'mililovesme';
    const passwordHash = await bcrypt.hash(initialPassword, 12);
    await pool.query(
      `INSERT INTO users (username, email, password_hash, role, must_change_password, bio)
       VALUES ($1, $2, $3, 'admin', TRUE, 'Kabootar Konect System Administrator')
       ON CONFLICT (username) DO NOTHING`,
      ['mili', 'admin@kabootarkonect.local', passwordHash],
    );
  }

  const existingAiConfig = await pool.query('SELECT id FROM ai_configs WHERE is_active = TRUE LIMIT 1');
  if (!existingAiConfig.rowCount) {
    const encryptedKey = config.openRouterApiKey ? encryptSecret(config.openRouterApiKey) : null;
    await pool.query(
      `INSERT INTO ai_configs (
        version, is_active, ai_name, preset_key, personality, tone, communication_style,
        formality_level, friendliness, humor_level, sarcasm_level, creativity,
        response_length, preferred_language, technical_emphasis, emoji_usage, markdown_usage,
        custom_system_prompt, custom_instructions_enabled, openrouter_api_key_enc, model_id
      ) VALUES (
        1, TRUE, 'Mili', 'friendly_assistant',
        'Friendly, knowledgeable virtual LAN gaming and Minecraft multiplayer companion',
        'casual', 'conversational', 30, 90, 50, 10, 65,
        'balanced', 'English', 70, 'moderate', TRUE,
        'You are Mili (@mili), the official AI assistant of Kabootar Konect. Help players troubleshoot WireGuard Virtual LAN connections, host and join Minecraft Java & Bedrock LAN worlds, and enjoy gaming together.',
        TRUE, $1, 'openai/gpt-4o-mini'
      )`,
      [encryptedKey],
    );
  }
}
