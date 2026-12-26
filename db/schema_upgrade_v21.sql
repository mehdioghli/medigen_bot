-- Medigen V2.1 additive migration. Run once on the existing Neon database.
-- Does not drop or rewrite existing user, menu, channel, or result data.
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS vip_level SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS vip_expires_at TIMESTAMPTZ;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS vip_consultations_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS vip_consultations_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS vip_source VARCHAR(32);
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS teacher_referral_code VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS tg_users_teacher_referral_code_uq ON tg_users(teacher_referral_code) WHERE teacher_referral_code IS NOT NULL;
CREATE TABLE IF NOT EXISTS tg_teacher_students (
 id BIGSERIAL PRIMARY KEY,
 teacher_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
 student_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
 source VARCHAR(32) NOT NULL DEFAULT 'teacher_link',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(teacher_id, student_id), CHECK (teacher_id <> student_id)
);
CREATE INDEX IF NOT EXISTS tg_teacher_students_teacher_idx ON tg_teacher_students(teacher_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tg_teacher_students_student_idx ON tg_teacher_students(student_id);
CREATE TABLE IF NOT EXISTS tg_teacher_required_channels (
 id BIGSERIAL PRIMARY KEY,
 teacher_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
 chat_id VARCHAR(100) NOT NULL,
 title VARCHAR(255) NOT NULL,
 invite_link VARCHAR(500),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(teacher_id, chat_id)
);
CREATE INDEX IF NOT EXISTS tg_teacher_required_channels_teacher_idx ON tg_teacher_required_channels(teacher_id);
CREATE TABLE IF NOT EXISTS tg_consultations (
 id BIGSERIAL PRIMARY KEY,
 telegram_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
 teacher_id BIGINT REFERENCES tg_users(telegram_id) ON DELETE SET NULL,
 vip_level SMALLINT NOT NULL,
 student_name VARCHAR(255) NOT NULL,
 phone VARCHAR(80) NOT NULL,
 availability TEXT NOT NULL,
 problem TEXT NOT NULL,
 status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','cancelled','completed')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), confirmed_at TIMESTAMPTZ, cancelled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tg_consultations_user_idx ON tg_consultations(telegram_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tg_consultations_status_idx ON tg_consultations(status, created_at);
CREATE TABLE IF NOT EXISTS tg_support_messages (
 id BIGSERIAL PRIMARY KEY,
 telegram_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
 direction VARCHAR(16) NOT NULL CHECK (direction IN ('user_to_admin','admin_to_user')),
 body TEXT NOT NULL,
 telegram_message_id BIGINT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tg_support_daily_idx ON tg_support_messages(telegram_id, direction, created_at DESC);
CREATE TABLE IF NOT EXISTS tg_broadcast_jobs (
 id BIGSERIAL PRIMARY KEY,
 sender_id BIGINT NOT NULL REFERENCES tg_users(telegram_id),
 audience VARCHAR(24) NOT NULL CHECK (audience IN ('all_students','selected_users','teacher_students')),
 teacher_id BIGINT REFERENCES tg_users(telegram_id) ON DELETE SET NULL,
 payload_chat_id BIGINT NOT NULL,
 payload_message_id BIGINT NOT NULL,
 status VARCHAR(20) NOT NULL DEFAULT 'queued', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), completed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS tg_broadcast_recipients (
 id BIGSERIAL PRIMARY KEY,
 job_id BIGINT NOT NULL REFERENCES tg_broadcast_jobs(id) ON DELETE CASCADE,
 telegram_id BIGINT NOT NULL,
 status VARCHAR(16) NOT NULL DEFAULT 'pending', error_text TEXT, sent_at TIMESTAMPTZ,
 UNIQUE(job_id, telegram_id)
);
CREATE INDEX IF NOT EXISTS tg_broadcast_pending_idx ON tg_broadcast_recipients(job_id, status);
CREATE TABLE IF NOT EXISTS tg_admin_audit (
 id BIGSERIAL PRIMARY KEY,
 admin_id BIGINT NOT NULL,
 action VARCHAR(80) NOT NULL,
 target_id BIGINT,
 details JSONB NOT NULL DEFAULT '{}'::jsonb,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO tg_bot_settings(setting_key,setting_value)
VALUES ('vip_tier_1_cost','400'),('vip_tier_2_cost','800'),('vip_tier_3_cost','1600')
ON CONFLICT(setting_key) DO NOTHING;
ALTER TABLE tg_bot_state ALTER COLUMN state_value TYPE TEXT;
CREATE TABLE IF NOT EXISTS tg_broadcast_draft_recipients (
  sender_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
  telegram_id BIGINT NOT NULL REFERENCES tg_users(telegram_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(sender_id,telegram_id)
);
ALTER TABLE tg_channel_groups ADD COLUMN IF NOT EXISTS invite_link VARCHAR(500);
CREATE TABLE IF NOT EXISTS tg_channel_forward_queue (
 id BIGSERIAL PRIMARY KEY,
 source_chat_id VARCHAR(100) NOT NULL,
 source_message_id BIGINT NOT NULL,
 target_chat_id VARCHAR(100) NOT NULL,
 status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 last_error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 sent_at TIMESTAMPTZ,
 UNIQUE(source_chat_id,source_message_id,target_chat_id)
);
CREATE INDEX IF NOT EXISTS tg_channel_forward_pending_idx ON tg_channel_forward_queue(status,created_at);
ALTER TABLE tg_broadcast_recipients ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tg_channel_forward_queue DROP CONSTRAINT IF EXISTS tg_channel_forward_queue_status_check;
ALTER TABLE tg_channel_forward_queue ADD CONSTRAINT tg_channel_forward_queue_status_check CHECK (status IN ('pending','processing','sent','failed'));
ALTER TABLE tg_channel_forward_queue ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE tg_broadcast_recipients ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
