-- Medigen additive upgrade. Safe to run on the existing Neon database.
-- Existing tables/data are preserved.
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS points INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS referred_by BIGINT;
ALTER TABLE tg_users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS tg_users_referral_code_uq ON tg_users(referral_code) WHERE referral_code IS NOT NULL;

ALTER TABLE tg_required_channels ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE tg_channel_groups ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE tg_menu_items ADD COLUMN IF NOT EXISTS link_list TEXT;
ALTER TABLE tg_menu_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE tg_menu_items DROP CONSTRAINT IF EXISTS tg_menu_items_content_type_check;
ALTER TABLE tg_menu_items ADD CONSTRAINT tg_menu_items_content_type_check
  CHECK (content_type IN ('menu','text','photo','video','document','audio','voice','animation','links'));

CREATE TABLE IF NOT EXISTS tg_content_channels (
  id BIGSERIAL PRIMARY KEY,
  chat_id VARCHAR(100) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_bot_settings (
  setting_key VARCHAR(100) PRIMARY KEY,
  setting_value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_user_nav (
  telegram_id BIGINT PRIMARY KEY,
  menu_id BIGINT REFERENCES tg_menu_items(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tg_result_exams ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE tg_result_exams ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days');
ALTER TABLE tg_result_submissions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days');
CREATE INDEX IF NOT EXISTS tg_result_exams_expiry_idx ON tg_result_exams(expires_at);
CREATE INDEX IF NOT EXISTS tg_result_submissions_expiry_idx ON tg_result_submissions(expires_at);

-- Exactly one mother channel. Keep the most recently added one if old data contains duplicates.
DELETE FROM tg_channel_groups WHERE kind='mother' AND id NOT IN (SELECT MAX(id) FROM tg_channel_groups WHERE kind='mother');
CREATE UNIQUE INDEX IF NOT EXISTS tg_one_mother_channel_idx
  ON tg_channel_groups(kind) WHERE kind='mother';

INSERT INTO tg_bot_settings(setting_key, setting_value)
VALUES ('welcome_before_start', 'برای شروع استفاده از ربات مدیژن، دکمه Start را بزنید.'),
       ('welcome_after_start', 'سلام! به ربات مدیژن خوش آمدید 🌱')
ON CONFLICT(setting_key) DO NOTHING;
