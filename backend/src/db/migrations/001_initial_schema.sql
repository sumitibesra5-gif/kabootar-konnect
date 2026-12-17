CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(32) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'user',
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  avatar_url TEXT,
  bio TEXT DEFAULT '',
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  current_activity TEXT DEFAULT '',
  privacy_profile_visibility VARCHAR(16) NOT NULL DEFAULT 'public',
  privacy_online_status BOOLEAN NOT NULL DEFAULT TRUE,
  is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  ban_reason TEXT,
  suspended_until TIMESTAMPTZ,
  reset_token_hash TEXT,
  reset_token_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_jti TEXT NOT NULL UNIQUE,
  device_platform VARCHAR(24) NOT NULL DEFAULT 'android',
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS friendships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(requester_id, addressee_id)
);

CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(12) NOT NULL UNIQUE,
  name VARCHAR(64) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category VARCHAR(32) NOT NULL DEFAULT 'Survival',
  game_type VARCHAR(32) NOT NULL DEFAULT 'Minecraft',
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  max_players INTEGER NOT NULL DEFAULT 8 CHECK (max_players BETWEEN 2 AND 64),
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT,
  subnet_octet INTEGER NOT NULL UNIQUE CHECK (subnet_octet BETWEEN 1 AND 254),
  ai_preset_key VARCHAR(40) NOT NULL DEFAULT 'friendly_assistant',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL DEFAULT 'member',
  virtual_ip INET NOT NULL,
  wg_public_key TEXT,
  public_endpoint TEXT,
  relay_only BOOLEAN NOT NULL DEFAULT FALSE,
  vpn_connected BOOLEAN NOT NULL DEFAULT FALSE,
  latency_ms INTEGER,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, user_id),
  UNIQUE (room_id, virtual_ip)
);

CREATE TABLE IF NOT EXISTS room_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS minecraft_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  host_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_username VARCHAR(32) NOT NULL,
  world_name VARCHAR(80) NOT NULL,
  edition VARCHAR(16) NOT NULL CHECK (edition IN ('java', 'bedrock')),
  host_virtual_ip INET NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  player_count INTEGER NOT NULL DEFAULT 1,
  max_players INTEGER NOT NULL DEFAULT 8,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (room_id, host_user_id, edition)
);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_type VARCHAR(16) NOT NULL CHECK (channel_type IN ('global', 'room', 'dm')),
  room_id UUID REFERENCES rooms(id) ON DELETE CASCADE,
  recipient_id UUID REFERENCES users(id) ON DELETE CASCADE,
  sender_id UUID REFERENCES users(id) ON DELETE SET NULL,
  sender_username VARCHAR(32) NOT NULL,
  is_ai BOOLEAN NOT NULL DEFAULT FALSE,
  reply_to_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  edited_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_created ON messages (channel_type, room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_dm_users ON messages (sender_id, recipient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version INTEGER NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  ai_name VARCHAR(32) NOT NULL DEFAULT 'Mili',
  preset_key VARCHAR(40) NOT NULL DEFAULT 'friendly_assistant',
  personality TEXT NOT NULL DEFAULT 'Warm, encouraging gaming and networking companion',
  tone VARCHAR(32) NOT NULL DEFAULT 'casual',
  communication_style VARCHAR(32) NOT NULL DEFAULT 'conversational',
  formality_level INTEGER NOT NULL DEFAULT 30,
  friendliness INTEGER NOT NULL DEFAULT 85,
  humor_level INTEGER NOT NULL DEFAULT 50,
  sarcasm_level INTEGER NOT NULL DEFAULT 10,
  creativity INTEGER NOT NULL DEFAULT 60,
  response_length VARCHAR(16) NOT NULL DEFAULT 'balanced',
  preferred_language VARCHAR(32) NOT NULL DEFAULT 'English',
  technical_emphasis INTEGER NOT NULL DEFAULT 65,
  emoji_usage VARCHAR(16) NOT NULL DEFAULT 'moderate',
  markdown_usage BOOLEAN NOT NULL DEFAULT TRUE,
  custom_system_prompt TEXT NOT NULL DEFAULT '',
  custom_instructions_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  allow_non_gaming BOOLEAN NOT NULL DEFAULT TRUE,
  participate_general BOOLEAN NOT NULL DEFAULT FALSE,
  respond_only_when_mentioned BOOLEAN NOT NULL DEFAULT TRUE,
  allow_technical_explanations BOOLEAN NOT NULL DEFAULT TRUE,
  terminology_level VARCHAR(16) NOT NULL DEFAULT 'adaptive',
  openrouter_api_key_enc TEXT,
  model_id VARCHAR(128) NOT NULL DEFAULT 'openai/gpt-4o-mini',
  temperature NUMERIC(3,2) NOT NULL DEFAULT 0.70,
  max_tokens INTEGER NOT NULL DEFAULT 600,
  top_p NUMERIC(3,2) NOT NULL DEFAULT 0.95,
  ai_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  daily_request_limit INTEGER NOT NULL DEFAULT 50,
  memory_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_history_messages INTEGER NOT NULL DEFAULT 12,
  context_retention_minutes INTEGER NOT NULL DEFAULT 60,
  allow_dm_context BOOLEAN NOT NULL DEFAULT FALSE,
  isolate_room_context BOOLEAN NOT NULL DEFAULT TRUE,
  permissions_json JSONB NOT NULL DEFAULT '{"answer_questions":true,"help_minecraft":true,"troubleshoot_vpn":true,"explain_networking":true,"gaming_recommendations":true,"participate_room_chat":false,"use_memory":true}'::jsonb,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  room_id UUID REFERENCES rooms(id) ON DELETE SET NULL,
  model_id VARCHAR(128) NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'success',
  is_playground BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(32) NOT NULL,
  title VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(64) NOT NULL,
  target_type VARCHAR(32) NOT NULL,
  target_id TEXT,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  level VARCHAR(16) NOT NULL DEFAULT 'info',
  module VARCHAR(48) NOT NULL,
  message TEXT NOT NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
